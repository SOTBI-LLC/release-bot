// Координатор автослияния: один Durable Object на задачу Jira. Хранит попытки, подтверждает переход
// по истории Jira, фиксирует группу PR и их SHA, ждёт готовности по alarm и выполняет только
// squash-слияние с зафиксированным SHA. Решения принимаются лишь по свежим ответам API,
// а в журнал попадают только локальные коды ошибок.
//
// До первого запроса слияния попытка остаётся ожидающей: её можно отменить, действует часовой срок
// и перед первым запросом выполняется полная сверка (Jira, состав группы, настройки, состояние PR).
// Фаза merging начинается только вместе с первым намерением и после этого не отменяется; новый запрос
// после паузы снова сверяет переход в Jira и состав группы, а намерение каждого запроса записывается до отправки.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { githubFailure, RequestBudgetExceeded } from '../github/http';
import type { GithubFailure } from '../github/http';
import {
	getCombinedStatus,
	getPullRequest,
	getRepositoryMergeSettings,
	listCheckRuns,
	listOpenPullRequestsToMaster,
	mergePullRequestSquash,
} from '../github/pulls';
import type { MergeOutcome, PullRequest, PullSummary } from '../github/pulls';
import { editCard, sendCard } from '../telegram/jiraMerge';
import { compareSnapshots, selectGroupPulls } from './branchKey';
import type { SnapshotPull } from './branchKey';
import { pullReference, renderCard } from './card';
import type { CardPhase, CardView } from './card';
import { fetchIssueHistory, fetchIssueSnapshot, jiraFailure } from './client';
import {
	JIRA_BASE_BRANCH,
	JIRA_TARGET_STATUS_ID,
	JiraMergeConfigError,
	MAX_GROUP_PULLS,
	MAX_API_REQUESTS,
	MAX_EXTERNAL_REQUESTS,
	SUBREQUEST_BUDGET,
	isJiraMergeEnabled,
	parseRepositories,
	repositoriesScope,
} from './config';
import { eventKey } from './event';
import type { JiraTransitionEvent } from './event';
import { evaluateCi, evaluatePull } from './readiness';
import type { BlockReason, CiVerdict, PullVerdict } from './readiness';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS, backoffDelay } from './schedule';
import { CoordinatorStore } from './store';
import type { AttemptRow, NewPull, PullRow } from './store';
import { TRANSITION_TIME_TOLERANCE_MS, isTransitionCurrent, resolveTransition } from './transition';
import type { JiraHistoryEntry, JiraIssueSnapshot } from './transition';

const PRE_MERGE_PHASES: ReadonlySet<CardPhase> = new Set<CardPhase>(['verifying', 'discovering', 'waiting']);
const RETRYABLE_PHASES: ReadonlySet<CardPhase> = new Set<CardPhase>(['blocked', 'cancelled', 'expired']);
/** Хранимая история попыток задачи: более старые удаляются при создании новой попытки. */
const KEEP_ATTEMPTS = 10;
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Карточку доставляют не более двух раз за попытку и повторяют только при повторяемых ошибках. */
const MAX_CARD_ATTEMPTS = 2;
/**
 * Повторяемый сбой редактирования откладывается на alarm с растущей задержкой, иначе завершённая
 * попытка осталась бы со старой карточкой (и кнопкой Cancel вместо Retry). После последней задержки карточка считается недоставленной.
 */
const CARD_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** После первого запроса слияния срок ожидания уже не действует; завершение ограничено двумя часами от начала. */
const MERGE_COMPLETION_MS = 2 * ATTEMPT_TTL_MS;
const ALARM_GRANULARITY_MS = 1000;
const SKIPPED_DETAIL = 'слияние не запрашивалось: группа остановлена';

export type AcceptReason = 'accepted' | 'duplicate' | 'disabled' | 'configuration';

export interface AcceptResult {
	accepted: boolean;
	reason: AcceptReason;
	generation?: number;
}

export interface MergePress {
	generation: number;
	messageId: number;
}

export type PressCode =
	| 'cancelled'
	| 'retry_scheduled'
	| 'stale_generation'
	| 'wrong_message'
	| 'wrong_phase'
	| 'disabled'
	| 'configuration'
	| 'jira_unavailable'
	| 'not_confirmed';

export interface MergePressResult {
	applied: boolean;
	code: PressCode;
	generation?: number;
}

export interface CoordinatorStatus {
	issueId: string;
	issueKey: string;
	generation: number;
	attempt: AttemptRow | null;
	pulls: PullRow[];
}

type StopReason =
	| 'disabled'
	| 'precondition'
	| 'merge_rejected'
	| 'merge_unconfirmed'
	| 'github_error'
	| 'github_unavailable'
	| 'jira_unavailable'
	| 'jira_left_status'
	| 'not_confirmed'
	| 'group_changed'
	| 'scope_changed'
	| 'ci_failed';

type JiraRead = { ok: true; issue: JiraIssueSnapshot; history: JiraHistoryEntry[] } | { ok: false };

/** Сверка известного перехода без побочных эффектов: вызывающий решает, ждать или останавливать. */
type JiraCheck = { code: 'ok' } | { code: 'left'; leftStatus: boolean } | { code: 'transient'; retryAfterMs: number | null } | { code: 'unavailable' };

type Precondition = { retry: true } | { retry: false; reason: BlockReason | 'group_changed'; detail: string };

/** Результат сравнения свежего списка репозитория с снимком группы. */
type RepoComparison = { kind: 'same' } | { kind: 'changed'; note: string } | { kind: 'stopped' };

type PullDetail = PullRequest;

function toSnapshot(pull: Pick<PullRow, 'repo' | 'number' | 'headSha'>): SnapshotPull {
	return { repo: pull.repo, number: pull.number, headSha: pull.headSha };
}

/** Имя репозитория из конфигурации и `full_name` GitHub могут различаться регистром. */
function sameRepo(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

function toNewPull(pull: PullSummary): NewPull {
	return { repo: pull.repo, number: pull.number, headRef: pull.headRef, headSha: pull.headSha, title: pull.title };
}

/** Заметка о первом расхождении свежего списка репозитория с ожидаемой частью группы; null — расхождений нет. */
function groupChange(issueKey: string, listed: PullSummary[], expected: SnapshotPull[]): string | null {
	const changes = compareSnapshots(expected, selectGroupPulls(listed, issueKey).map(toSnapshot));
	return changes.length > 0 ? `${pullReference(changes[0]!)}: ${changes[0]!.detail}` : null;
}

/** Новое сообщение карточки при остановке между запросами: согласование или группа изменились, пока была пауза. */
const REQUEST_WITHHELD_NOTE = 'следующий запрос слияния не отправлен';

function attemptReason(row: PullRow): StopReason {
	if (row.status === 'unconfirmed' || row.resultCode === 'confirmed_open') return 'merge_unconfirmed';
	if (row.resultCode === 'precondition' || row.resultCode === 'github_error') return row.resultCode;
	return 'merge_rejected';
}

/** Причина отказа прямо перед запросом слияния: 'retry' — GitHub или CI ещё не готовы ответить. */
function preconditionVerdict(pull: PullDetail, headSha: string, squashAllowed: boolean, ci: CiVerdict): Precondition | null {
	if (pull.headSha !== headSha) return { retry: false, reason: 'group_changed', detail: 'появился новый коммит' };
	if (pull.merged || pull.state !== 'open') return { retry: false, reason: 'closed', detail: 'PR закрыт' };
	if (pull.draft) return { retry: false, reason: 'draft', detail: 'черновик' };
	if (pull.baseRef !== JIRA_BASE_BRANCH) return { retry: false, reason: 'base_changed', detail: 'изменена базовая ветка' };
	if (pull.headRepo?.toLowerCase() !== pull.repo.toLowerCase()) return { retry: false, reason: 'fork', detail: 'исходная ветка из форка' };
	if (!squashAllowed) return { retry: false, reason: 'squash_disabled', detail: 'squash запрещён настройками репозитория' };
	if (pull.mergeable === false || pull.mergeableState === 'dirty') return { retry: false, reason: 'conflict', detail: 'конфликт с master' };
	// Результат проверок той же версии мог измениться без смены SHA: повторный запуск, опоздавший статус.
	if (ci.state === 'failed') return { retry: false, reason: 'ci_failed', detail: `CI: ${ci.detail}` };
	if (ci.state !== 'passed') return { retry: true };
	if (pull.mergeable === null || pull.mergeableState === null || pull.mergeableState === 'unknown') return { retry: true };
	if (pull.mergeableState === 'blocked' || pull.mergeableState === 'unstable') return { retry: true };
	return null;
}

export class JiraMergeCoordinator extends DurableObject<Env> {
	private readonly store: CoordinatorStore;
	private cardChain: Promise<void> = Promise.resolve();
	/** Исходящие запросы с начала одного alarm: работа делится по бюджету подзапросов. */
	private spent = 0;
	private readonly hooks = {
		onRequest: () => {
			if (this.spent >= MAX_API_REQUESTS) throw new RequestBudgetExceeded();
			this.spent += 1;
		},
	};

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.store = new CoordinatorStore(ctx.storage);
		ctx.blockConcurrencyWhile(async () => this.store.initialize());
	}

	/** Webhook: создаёт попытку для нового события либо сообщает о повторной доставке. */
	async accept(event: JiraTransitionEvent): Promise<AcceptResult> {
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) return { accepted: false, reason: 'disabled' };
		const repositories = this.repositories();
		if (repositories === null) return { accepted: false, reason: 'configuration' };

		const key = eventKey(event);
		const changelogId = event.changelogId ?? null;
		const now = Date.now();
		// Повтор той же доставки отличается только временем smart value: такая попытка уже есть,
		// и вторая карточка не нужна. Событие и попытка записываются без ожидания между ними.
		const again = this.store.redelivery(event.issueId, event.fromStatusId, event.toStatusId, event.transitionedAt, TRANSITION_TIME_TOLERANCE_MS, changelogId);
		if (again) return { accepted: false, reason: 'duplicate', generation: again.generation };
		if (!this.store.insertEvent(key, event.issueId, event.issueKey, event.transitionedAt, event.fromStatusId, event.toStatusId, changelogId, now)) {
			return { accepted: false, reason: 'duplicate', generation: this.store.eventGeneration(key) };
		}
		const generation = this.store.latestGeneration() + 1;
		this.store.setIssue(event.issueId, event.issueKey);
		this.store.insertAttempt({
			generation,
			issueId: event.issueId,
			issueKey: event.issueKey,
			retriedFrom: null,
			transitionedAt: event.transitionedAt,
			fromStatusId: event.fromStatusId,
			changelogId,
			startedAt: now,
			deadline: now + ATTEMPT_TTL_MS,
			scope: repositoriesScope(repositories),
			createdBy: 'webhook',
		});
		this.store.assignEvent(key, generation);
		this.store.prune(generation, now, KEEP_ATTEMPTS, EVENT_RETENTION_MS);
		console.info('jira merge: attempt accepted', { generation });
		await this.settle(generation);
		return { accepted: true, reason: 'accepted', generation };
	}

	/**
	 * Cancel: отменяет ожидание до начала слияний. Кнопка должна относиться к своей попытке и её сообщению;
	 * пока новая попытка не подтвердила переход, она не делает недействительными кнопки предыдущей.
	 */
	async cancel(press: MergePress): Promise<MergePressResult> {
		const attempt = this.store.attempt(press.generation);
		if (!attempt || attempt.generation < this.store.latestConfirmedGeneration()) return { applied: false, code: 'stale_generation' };
		if (attempt.cardMessageId === null || attempt.cardMessageId !== press.messageId) return { applied: false, code: 'wrong_message' };
		if (!PRE_MERGE_PHASES.has(attempt.phase)) return { applied: false, code: 'wrong_phase' };
		if (!this.store.cancelWaiting(attempt.generation, 'user', Date.now())) return { applied: false, code: 'wrong_phase' };
		await this.settle(attempt.generation);
		return { applied: true, code: 'cancelled', generation: attempt.generation };
	}

	/**
	 * Retry: новая попытка с новой сверкой Jira, снимком, карточкой и сроком; повторное нажатие даёт одну попытку.
	 * Известный переход сверяется с Jira до того, как новое поколение зафиксировано: если задача покинула
	 * статус или Jira недоступна, поколение и карточка остаются прежними. Действительна кнопка попытки,
	 * после которой нет более новой попытки с подтверждённым переходом: поздний webhook старого перехода
	 * создаёт более новое поколение, но Jira его не подтвердит, и оно не должно блокировать действующую карточку.
	 */
	async retry(press: MergePress): Promise<MergePressResult> {
		const attempt = this.store.attempt(press.generation);
		if (!attempt || !this.retryCurrent(attempt)) return { applied: false, code: 'stale_generation' };
		if (attempt.cardMessageId === null || attempt.cardMessageId !== press.messageId) return { applied: false, code: 'wrong_message' };
		if (!this.retryable(attempt)) return { applied: false, code: 'wrong_phase' };
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) return { applied: false, code: 'disabled' };
		const repositories = this.repositories();
		if (repositories === null) return { applied: false, code: 'configuration' };

		// У RPC отдельный бюджет. Retry может выполняться одновременно с alarm.
		let requests = 0;
		const check = await this.confirmCurrent(attempt, {
			onRequest: () => {
				if (++requests > MAX_API_REQUESTS) throw new RequestBudgetExceeded();
			},
		});
		if (check.code === 'unavailable' || check.code === 'transient') return { applied: false, code: 'jira_unavailable' };
		if (check.code === 'left') return { applied: false, code: 'not_confirmed' };
		// После сетевого вызова кнопка могла устареть — в том числе первым нажатием двойного клика.
		const again = this.store.attempt(attempt.generation);
		if (!again || !this.retryCurrent(again) || !this.retryable(again) || again.cardMessageId !== press.messageId) {
			return { applied: false, code: 'stale_generation' };
		}

		const now = Date.now();
		// Номер следующего поколения — за последней существующей попыткой: более новые могли создать webhook'ы.
		const generation = this.store.latestGeneration() + 1;
		this.store.insertAttempt({
			generation,
			issueId: attempt.issueId,
			issueKey: attempt.issueKey,
			retriedFrom: attempt.generation,
			transitionedAt: attempt.transitionedAt,
			fromStatusId: attempt.fromStatusId,
			// Известный ID записи истории передаётся как changelogId: новая попытка подтвердит тот же переход.
			changelogId: attempt.transitionId ?? attempt.changelogId,
			startedAt: now,
			deadline: now + ATTEMPT_TTL_MS,
			scope: repositoriesScope(repositories),
			createdBy: 'retry',
		});
		this.store.prune(generation, now, KEEP_ATTEMPTS, EVENT_RETENTION_MS);
		console.info('jira merge: attempt scheduled by retry', { generation });
		await this.settle(generation);
		return { applied: true, code: 'retry_scheduled', generation };
	}

	async status(): Promise<CoordinatorStatus> {
		const state = this.store.state();
		const generation = this.store.latestGeneration();
		return {
			issueId: state.issueId,
			issueKey: state.issueKey,
			generation,
			attempt: generation > 0 ? (this.store.attempt(generation) ?? null) : null,
			pulls: generation > 0 ? this.store.pulls(generation) : [],
		};
	}

	async alarm(): Promise<void> {
		this.spent = 0;
		try {
			await this.runAlarm();
		} finally {
			this.spent = 0;
		}
	}

	private async runAlarm(): Promise<void> {
		const now = Date.now();
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) {
			await this.stopDisabled();
		} else {
			for (const generation of this.store.activeGenerations(now)) {
				if (!this.hasBudget(3)) break;
				try {
					await this.process(generation, now);
				} catch (error) {
					if (error instanceof RequestBudgetExceeded) {
						const current = this.store.attempt(generation);
						if (current) await this.pause(current);
						break;
					}
					// Неожиданный сбой не должен глушить попытку: логируем код и переносим проверку.
					console.error('jira merge: attempt processing failed', { generation, code: error instanceof Error ? error.name : 'unknown' });
					const attempt = this.store.attempt(generation);
					if (attempt) await this.postpone(attempt, null, attempt.failures + 1);
				}
			}
		}
		// Отложенная доставка карточек выполняется независимо от попыток — в том числе уже завершённых.
		for (const generation of this.store.dueCards(now)) {
			if (!this.hasBudget(1)) break;
			await this.syncCard(generation);
		}
		await this.scheduleAlarm();
	}

	/** Retry доступен, когда ни один PR не слит: новая попытка заново снимет актуальную группу. */
	private retryable(attempt: AttemptRow): boolean {
		if (attempt.phase !== 'failed') return RETRYABLE_PHASES.has(attempt.phase);
		// У старых попыток несверенное намерение могло остаться даже в фазе failed.
		return !this.store.pulls(attempt.generation).some((row) => row.status === 'merged' || row.status === 'merging' || row.status === 'unconfirmed');
	}

	/** Кнопка Retry действительна, пока нет более новой попытки с подтверждённым переходом и попытку ещё не перезапускали. */
	private retryCurrent(attempt: AttemptRow): boolean {
		return attempt.generation >= this.store.latestConfirmedGeneration() && this.store.retriedFrom(attempt.generation) === null;
	}

	private repositories(): string[] | null {
		try {
			return parseRepositories(this.env.JIRA_MERGE_REPOSITORIES);
		} catch (error) {
			if (error instanceof JiraMergeConfigError) {
				console.error('jira merge: configuration rejected', { code: error.code });
				return null;
			}
			throw error;
		}
	}

	private githubToken(): string {
		return this.env.GITHUB_MERGE_TOKEN;
	}

	/** Достаточно ли бюджета на следующий шаг указанной стоимости. */
	private hasBudget(cost: number): boolean {
		return this.spent + cost <= SUBREQUEST_BUDGET;
	}

	private async process(generation: number, now: number): Promise<void> {
		const attempt = this.store.attempt(generation);
		if (!attempt) return;
		// Точка возобновления: если обработчик оборвётся во время обращений к API, проверка повторится.
		this.store.touch(generation, now + CHECK_INTERVAL_MS);
		switch (attempt.phase) {
			case 'verifying':
				return this.verify(attempt);
			case 'discovering':
				return this.discover(attempt);
			case 'waiting':
				// После задержки или перезапуска устаревший раунд нельзя продолжать с середины.
				if (attempt.roundAt === null || now - attempt.roundAt >= CHECK_INTERVAL_MS) {
					this.store.setRound(generation, now);
					this.store.setStage(generation, 'recheck', 0);
					return this.recheck(this.store.attempt(generation)!);
				}
				switch (attempt.stage) {
					case 'recheck':
						return this.recheck(attempt);
					case 'evaluate':
						return this.evaluate(attempt);
					case 'pre_merge':
						return this.prepareMerge(attempt);
				}
				return undefined;
			case 'merging': {
				// Позиция сверки перед новым запросом продолжается только в пределах свежего раунда.
				if (attempt.cursor > 0 && (attempt.roundAt === null || now - attempt.roundAt >= CHECK_INTERVAL_MS)) {
					this.store.setStage(generation, 'recheck', 0);
				}
				return this.mergeRemaining(this.store.attempt(generation) ?? attempt, false);
			}
			default:
				return undefined;
		}
	}

	/** Выключенная интеграция останавливает все активные попытки сразу, не дожидаясь расписания. */
	private async stopDisabled(): Promise<void> {
		const now = Date.now();
		for (const generation of this.store.allActiveGenerations()) {
			if (!this.hasBudget(1)) break;
			const attempt = this.store.attempt(generation);
			if (!attempt) continue;
			if (PRE_MERGE_PHASES.has(attempt.phase)) {
				this.store.cancelWaiting(generation, 'disabled', now);
				await this.syncCard(generation);
			} else if (attempt.phase === 'merging') {
				await this.finishMerging(attempt, 'disabled', 'автослияние выключено');
			}
		}
	}

	private async verify(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		const jira = await this.readJira(attempt);
		if (!jira.ok) return undefined;

		const resolution = resolveTransition(jira.issue, jira.history, {
			issueId: attempt.issueId,
			issueKey: attempt.issueKey,
			fromStatusId: attempt.fromStatusId,
			transitionedAt: attempt.transitionedAt,
			changelogId: attempt.changelogId ?? undefined,
		});
		if (!resolution.ok) {
			console.warn('jira merge: transition not confirmed', { generation: attempt.generation, code: resolution.reason });
			return this.block(attempt, 'not_confirmed', null, Date.now());
		}
		// Повторная доставка под другим ключом события: переход уже выполнен другой попыткой.
		if (attempt.createdBy === 'webhook' && this.store.transitionHandled(resolution.transitionId, attempt.generation)) {
			this.store.cancelWaiting(attempt.generation, 'duplicate_transition', Date.now());
			await this.settle(attempt.generation);
			return undefined;
		}
		const superseded = this.store.cancelOtherWaiting(attempt.generation, 'superseded', Date.now());
		if (!this.store.confirmTransition(attempt.generation, resolution.transitionId, resolution.transitionedAt, Date.now())) {
			await this.settle(attempt.generation);
			return undefined;
		}
		for (const other of superseded) await this.syncCard(other);
		const confirmed = this.store.attempt(attempt.generation);
		if (confirmed) await this.discover(confirmed);
	}

	/**
	 * Поиск группы по всем репозиториям. Уже прочитанные версии сохраняются сразу: если обход
	 * прерван, на повторе пропущенные репозитории не перечитываются, а изменившийся PR останавливает
	 * попытку — новая версия кода не становится частью согласования незаметно.
	 */
	private async discover(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		if (attempt.cursor > 0 || attempt.failures > 0) {
			// Возобновлённый поиск: после первого обхода могло пройти время, переход сверяется заново.
			const check = await this.confirmCurrent(attempt);
			if (check.code !== 'ok') return this.settleOnJiraCheck(attempt, check);
		}
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) return this.block(attempt, 'scope_changed', null, Date.now());

		for (let index = attempt.cursor; index < repositories.length; index++) {
			if (!this.hasBudget(1)) return this.hop(attempt, index);
			const repo = repositories[index]!;
			try {
				const listed = await listOpenPullRequestsToMaster(this.env, this.githubToken(), repo, this.hooks, (page) => {
					for (const pull of selectGroupPulls(page, attempt.issueKey)) this.store.insertObservedPull(attempt.generation, toNewPull(pull));
				});
				const observed = this.store.observedPulls(attempt.generation).filter((pull) => sameRepo(pull.repo, repo));
				const changed = groupChange(attempt.issueKey, listed, observed);
				if (changed) return this.block(attempt, 'group_changed', changed, Date.now());
			} catch (error) {
				const failure = githubFailure(error);
				console.warn('jira merge: pull list failed', { generation: attempt.generation, repo, code: failure.code, transient: failure.kind === 'transient' });
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return this.block(attempt, 'search_incomplete', `${repo}: чтение недоступно`, Date.now());
			}
			this.store.setStage(attempt.generation, attempt.stage, index + 1);
		}

		const group = this.store.observedPulls(attempt.generation);
		if (group.length === 0) return this.block(attempt, 'no_pulls', null, Date.now());
		if (group.length > MAX_GROUP_PULLS) return this.block(attempt, 'too_many_pulls', null, Date.now());
		if (!this.store.startWaiting(attempt.generation, Date.now())) {
			await this.settle(attempt.generation);
			return undefined;
		}
		this.store.insertPulls(attempt.generation, group);
		this.store.clearDiscovery(attempt.generation);
		this.store.setRound(attempt.generation, Date.now());
		this.store.setStage(attempt.generation, 'evaluate', 0);
		await this.syncCard(attempt.generation);
		const waiting = this.store.attempt(attempt.generation);
		if (waiting) await this.evaluate(waiting);
	}

	/** Начало раунда ожидания: срок, переход в Jira, область поиска и неизменность группы по репозиториям. */
	private async recheck(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		const jira = await this.readJira(attempt);
		if (!jira.ok) return undefined;
		if (!isTransitionCurrent(jira.issue, jira.history, attempt.transitionId ?? '', attempt)) {
			return this.blockTransition(attempt, jira.issue.statusId !== JIRA_TARGET_STATUS_ID);
		}
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) return this.block(attempt, 'scope_changed', null, Date.now());

		const snapshot = this.store.pulls(attempt.generation).map(toSnapshot);
		for (let index = attempt.cursor; index < repositories.length; index++) {
			if (!this.hasBudget(1)) return this.hop(attempt, index);
			const repo = repositories[index]!;
			const comparison = await this.compareRepo(attempt, repo, snapshot.filter((pull) => sameRepo(pull.repo, repo)));
			if (comparison.kind === 'stopped') return undefined;
			if (comparison.kind === 'changed') return this.block(attempt, 'group_changed', comparison.note, Date.now());
			this.store.setStage(attempt.generation, 'recheck', index + 1);
		}
		this.store.setStage(attempt.generation, 'evaluate', 0);
		const fresh = this.store.attempt(attempt.generation);
		if (fresh?.phase === 'waiting') await this.evaluate(fresh);
	}

	/** Свежий список одного репозитория; ошибка чтения классифицируется так же, как в клиенте GitHub. */
	private async listRepo(repo: string): Promise<{ ok: true; listed: PullSummary[] } | { ok: false; failure: GithubFailure }> {
		try {
			return { ok: true, listed: await listOpenPullRequestsToMaster(this.env, this.githubToken(), repo, this.hooks) };
		} catch (error) {
			return { ok: false, failure: githubFailure(error) };
		}
	}

	/** Свежий список одного репозитория против снимка; чтение не завершено — попытка уже перенесена или остановлена. */
	private async compareRepo(attempt: AttemptRow, repo: string, expected: SnapshotPull[]): Promise<RepoComparison> {
		const read = await this.listRepo(repo);
		if (!read.ok) {
			console.warn('jira merge: pull list failed', { generation: attempt.generation, repo, code: read.failure.code, transient: read.failure.kind === 'transient' });
			if (read.failure.kind === 'transient') await this.postpone(attempt, read.failure.retryAfterMs, attempt.failures + 1);
			else await this.block(attempt, 'search_incomplete', `${repo}: чтение недоступно`, Date.now());
			return { kind: 'stopped' };
		}
		const note = groupChange(attempt.issueKey, read.listed, expected);
		return note === null ? { kind: 'same' } : { kind: 'changed', note };
	}

	private async readJira(attempt: AttemptRow): Promise<JiraRead> {
		const check = await this.readJiraNow(attempt);
		if (check.issue) return { ok: true, issue: check.issue, history: check.history! };
		console.warn('jira merge: jira read failed', { generation: attempt.generation, code: check.code });
		if (check.code === 'transient') await this.postpone(attempt, check.retryAfterMs ?? null, attempt.failures + 1);
		else await this.block(attempt, 'jira_unavailable', null, Date.now());
		return { ok: false };
	}

	/** Чтение задачи и истории Jira с сохранением позиции; ошибка чтения никогда не считается подтверждением. */
	private async readJiraNow(attempt: AttemptRow, hooks = this.hooks): Promise<JiraCheck & { issue?: JiraIssueSnapshot; history?: JiraHistoryEntry[] }> {
		try {
			const [issue, history] = await Promise.allSettled([
				fetchIssueSnapshot(this.env, attempt.issueKey, hooks),
				fetchIssueHistory(this.env, attempt.issueKey, hooks, {
					cursor: this.store.historyCursor(attempt.generation),
					save: (cursor) => this.store.saveHistory(attempt.generation, cursor),
				}),
			]);
			if (issue.status === 'rejected') throw issue.reason;
			if (history.status === 'rejected') throw history.reason;
			return { code: 'ok', issue: issue.value, history: history.value };
		} catch (error) {
			if (error instanceof RequestBudgetExceeded) {
				if (hooks === this.hooks) throw error;
				return { code: 'unavailable' };
			}
			const failure = jiraFailure(error);
			return failure.transient ? { code: 'transient', retryAfterMs: failure.retryAfterMs } : { code: 'unavailable' };
		}
	}

	/** Подтверждённый переход всё ещё актуален: задача та же, в целевом статусе, переход — последний. */
	private async confirmCurrent(attempt: AttemptRow, hooks = this.hooks): Promise<JiraCheck> {
		const read = await this.readJiraNow(attempt, hooks);
		if (!read.issue || !read.history) return read;
		const resolution = resolveTransition(read.issue, read.history, {
			...attempt,
			changelogId: attempt.transitionId ?? attempt.changelogId ?? undefined,
		});
		if (resolution.ok) return { code: 'ok' };
		return { code: 'left', leftStatus: read.issue.statusId !== JIRA_TARGET_STATUS_ID };
	}

	private async settleOnJiraCheck(attempt: AttemptRow, check: JiraCheck): Promise<void> {
		if (check.code === 'transient') return this.postpone(attempt, check.retryAfterMs, attempt.failures + 1);
		if (check.code === 'unavailable') return this.block(attempt, 'jira_unavailable', null, Date.now());
		return this.blockTransition(attempt, check.code === 'left' ? check.leftStatus : false);
	}

	private async blockTransition(attempt: AttemptRow, leftStatus: boolean): Promise<void> {
		console.warn('jira merge: transition no longer current', { generation: attempt.generation, code: leftStatus ? 'jira_left_status' : 'not_confirmed' });
		return this.block(attempt, leftStatus ? 'jira_left_status' : 'not_confirmed', null, Date.now());
	}

	/**
	 * Оценивает готовность каждого PR по свежему чтению; блокировка важнее ожидания, а любые ошибки
	 * не дают слить по устаревшим данным. Позиция сохраняется до чтения, поэтому раунд продолжается
	 * после исчерпания бюджета. После сбоя начинается новый раунд.
	 */
	private async evaluate(attempt: AttemptRow): Promise<void> {
		const rows = this.store.pulls(attempt.generation);
		for (const repo of new Set(rows.map((row) => row.repo))) {
			if (this.store.hasRepositorySettings(attempt.generation, repo)) continue;
			if (!this.hasBudget(1)) return this.hop(attempt, attempt.cursor);
			try {
				const settings = await getRepositoryMergeSettings(this.env, this.githubToken(), repo, this.hooks);
				this.store.saveSquashAllowed(attempt.generation, repo, settings.allowSquashMerge && !settings.archived);
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return this.block(attempt, 'github_error', `${repo}: чтение недоступно`, Date.now());
			}
		}

		for (let index = attempt.cursor; index < rows.length; index++) {
			const row = rows[index]!;
			if (!this.hasBudget(3)) return this.hop(attempt, index);
			let verdict: PullVerdict;
			try {
				const pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number, this.hooks);
				if (pull.headSha !== row.headSha) {
					await this.syncCard(attempt.generation);
					return this.block(attempt, 'group_changed', `${pullReference(row)}: появился новый коммит`, Date.now());
				}
				const runs = await listCheckRuns(this.env, this.githubToken(), row.repo, row.headSha, this.hooks);
				const combined = await getCombinedStatus(this.env, this.githubToken(), row.repo, row.headSha, this.hooks);
				verdict = evaluatePull({ pull, ci: evaluateCi(runs, combined, row.number), squashAllowed: this.store.squashAllowed(attempt.generation, row.repo) });
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') {
					this.store.setStage(attempt.generation, 'evaluate', index);
					return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				}
				this.store.setPullStatus(attempt.generation, row.repo, row.number, 'blocked', 'не удалось прочитать PR', 'github_error');
				return this.block(attempt, 'github_error', `${pullReference(row)}: чтение недоступно`, Date.now());
			}
			this.store.setPullStatus(attempt.generation, row.repo, row.number, verdict.state, verdict.state === 'ready' ? null : verdict.detail, verdict.state === 'blocked' ? verdict.reason : null);
			this.store.setStage(attempt.generation, 'evaluate', index + 1);
		}

		// Во время чтения GitHub попытку могли отменить: тогда никакого слияния.
		const fresh = this.store.attempt(attempt.generation);
		if (!fresh || fresh.phase !== 'waiting') return this.syncCard(attempt.generation);
		const current = this.store.pulls(attempt.generation);
		const blocked = current.find((row) => row.status === 'blocked');
		if (blocked) return this.block(attempt, blocked.resultCode ?? 'github_error', `${pullReference(blocked)}: ${blocked.detail ?? ''}`, Date.now());
		if (!current.every((row) => row.status === 'ready')) {
			this.store.setStage(attempt.generation, 'recheck', 0);
			return this.postpone(fresh, null, 0);
		}
		this.store.setStage(attempt.generation, 'pre_merge', 0);
		const ready = this.store.attempt(attempt.generation);
		if (ready) await this.prepareMerge(ready);
	}

	/**
	 * Финальная сверка непосредственно перед первым запросом слияния — после всех чтений и ожиданий:
	 * переход в Jira, состав группы, свежие настройки каждого репозитория группы и состояние каждого PR.
	 * Любое изменение останавливает попытку с нулём запросов; только после этого фиксируется намерение.
	 */
	private async prepareMerge(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) {
			this.store.cancelWaiting(attempt.generation, 'disabled', now);
			return this.settle(attempt.generation);
		}
		const check = await this.confirmCurrent(attempt);
		if (check.code !== 'ok') {
			if (check.code === 'transient') return this.postpone(attempt, check.retryAfterMs, attempt.failures + 1);
			return this.settleOnJiraCheck(attempt, check);
		}
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) return this.block(attempt, 'scope_changed', null, Date.now());

		const rows = this.store.pulls(attempt.generation);
		const repos = [...new Set(rows.map((row) => row.repo))];
		const snapshot = rows.map(toSnapshot);
		// Состав группы проверяется по всем разрешённым репозиториям: новый PR в любом из них меняет группу.
		for (let index = attempt.cursor; index < repositories.length; index++) {
			if (!this.hasBudget(1)) return this.hop(attempt, index);
			const repo = repositories[index]!;
			const comparison = await this.compareRepo(attempt, repo, snapshot.filter((pull) => sameRepo(pull.repo, repo)));
			if (comparison.kind === 'stopped') return undefined;
			if (comparison.kind === 'changed') return this.block(attempt, 'group_changed', comparison.note, Date.now());
			this.store.setStage(attempt.generation, 'pre_merge', index + 1);
		}
		// Настройки и детали всех PR должны поместиться в один шаг вместе с первым PUT.
		if (!this.hasBudget(repos.length + rows.length + 3)) return this.hop(attempt, repositories.length);
		const squashAllowed = new Map<string, boolean>();
		for (const repo of repos) {
			try {
				const settings = await getRepositoryMergeSettings(this.env, this.githubToken(), repo, this.hooks);
				squashAllowed.set(repo, settings.allowSquashMerge && !settings.archived);
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return this.block(attempt, 'github_error', `${repo}: чтение недоступно`, Date.now());
			}
			const disabled = squashAllowed.get(repo) === false;
			if (disabled) {
				const pull = rows.find((row) => row.repo === repo)!;
				return this.block(attempt, 'squash_disabled', `${pullReference(pull)}: squash запрещён настройками репозитория`, Date.now());
			}
		}

		for (const row of rows) {
			let pull: PullDetail;
			try {
				pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number, this.hooks);
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return this.block(attempt, 'github_error', `${pullReference(row)}: чтение недоступно`, Date.now());
			}
			const problem = preconditionVerdict(pull, row.headSha, squashAllowed.get(row.repo) === true, { state: 'passed' });
			if (problem?.retry) {
				// GitHub ещё пересчитывает возможность слияния: полный раунд повторится позже.
				this.store.setStage(attempt.generation, 'recheck', 0);
				return this.postpone(attempt, null, 0);
			}
			if (problem) return this.block(attempt, problem.reason, `${pullReference(row)}: ${problem.detail}`, Date.now());
		}

		// После чтений срок мог истечь, попытку могли отменить или выключить интеграцию.
		const after = Date.now();
		if (after >= attempt.deadline) return this.expire(attempt);
		if (attempt.roundAt === null || after - attempt.roundAt >= CHECK_INTERVAL_MS) {
			return this.hop({ ...attempt, stage: 'recheck' }, 0);
		}
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) {
			this.store.cancelWaiting(attempt.generation, 'disabled', after);
			return this.settle(attempt.generation);
		}
		// Пагинация и перенаправления могли израсходовать запас после предварительной оценки.
		if (this.spent >= MAX_API_REQUESTS) return this.hop(attempt, repositories.length);
		const first = rows[0]!;
		// Синхронная заявка вместе с первым намерением решает гонку с Cancel: после неё отменить попытку нельзя.
		if (!this.store.claimFirstMerge(attempt.generation, first.repo, first.number, after, after + CHECK_INTERVAL_MS)) return this.settle(attempt.generation);
		const claimed = this.store.attempt(attempt.generation);
		if (claimed) await this.mergeRemaining(claimed, true);
	}

	/** Сливает PR группы по порядку; намерение каждого запроса фиксируется до его отправки. */
	private async mergeRemaining(attempt: AttemptRow, sendFirst: boolean): Promise<void> {
		const now = Date.now();
		if (now >= attempt.startedAt + MERGE_COMPLETION_MS) return this.finishMerging(attempt, 'github_unavailable', 'превышено время завершения');

		// Первый запрос следует за финальной сверкой; после паузы любой новый запрос начинается со сверки заново.
		let verified = sendFirst;
		let firstPending = sendFirst;
		for (const row of this.store.pulls(attempt.generation)) {
			if (row.status === 'merged' || row.status === 'skipped') continue;
			if (row.status === 'failed' || row.status === 'unconfirmed') {
				return this.finishMerging(attempt, attemptReason(row), `${pullReference(row)}: ${row.status === 'unconfirmed' ? 'результат не подтверждён' : 'слияние отклонено'}`);
			}
			if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) return this.finishMerging(attempt, 'disabled', 'автослияние выключено');

			let outcome: MergeOutcome;
			if (row.status === 'merging' && firstPending) {
				// Намерение только что зафиксировано финальной сверкой, запрос ещё не отправлялся;
				// бюджет на него проверен до заявки, поэтому пауза здесь невозможна.
				firstPending = false;
				outcome = await mergePullRequestSquash(this.env, this.githubToken(), row.repo, row.number, row.headSha, this.hooks);
			} else if (row.status === 'merging') {
				// Ранее отправленный запрос без результата: сначала сверяем фактическое состояние PR и никогда не повторяем вслепую.
				if (!this.hasBudget(1)) return this.pause(attempt);
				const reconciled = await this.reconcile(attempt, row);
				if (reconciled === 'postponed') return undefined;
				if (reconciled !== 'merged') return this.finishMerging(attempt, 'merge_unconfirmed', `${pullReference(row)}: результат не подтверждён`);
				continue;
			} else {
				if (!verified) {
					// Намерения по этому PR ещё нет: сначала сверка перехода и группы, как перед первым запросом.
					const revalidation = await this.revalidateMerge(attempt);
					if (revalidation !== 'ok') return undefined;
					verified = true;
				}
				// На запрос следующего PR нужны настройки, PR, два чтения CI и сам запрос; сверка потерянного
				// ответа идёт в резерве сверх бюджета либо со следующим срабатыванием — намерение уже сохранено.
				if (!this.hasBudget(5)) return this.pause(attempt);
				// Свежие предусловия: настройки репозитория, состояние PR и CI той же версии с неизменным SHA.
				let pull: PullDetail;
				let allowed: boolean;
				let ci: CiVerdict;
				try {
					const settings = await getRepositoryMergeSettings(this.env, this.githubToken(), row.repo, this.hooks);
					const runs = await listCheckRuns(this.env, this.githubToken(), row.repo, row.headSha, this.hooks);
					const combined = await getCombinedStatus(this.env, this.githubToken(), row.repo, row.headSha, this.hooks);
					// Читаем PR последним: пока загружались страницы CI, база могла измениться без смены head SHA.
					pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number, this.hooks);
					allowed = settings.allowSquashMerge && !settings.archived;
					ci = evaluateCi(runs, combined, row.number);
				} catch (error) {
					const failure = githubFailure(error);
					if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
					this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', 'github_error', Date.now());
					return this.finishMerging(attempt, 'github_error', `${pullReference(row)}: чтение недоступно`);
				}
				const problem = preconditionVerdict(pull, row.headSha, allowed, ci);
				if (problem?.retry) return this.postpone(attempt, null, attempt.failures);
				if (problem) {
					const reason = problem.reason === 'ci_failed' ? 'ci_failed' : 'precondition';
					this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', reason, Date.now());
					return this.finishMerging(attempt, reason, `${pullReference(row)}: ${problem.detail}`);
				}
				// За время чтения страниц CI мог истечь срок сверки, даже если alarm пришёл вовремя.
				const after = Date.now();
				if (after >= attempt.startedAt + MERGE_COMPLETION_MS) return this.finishMerging(attempt, 'github_unavailable', 'превышено время завершения');
				const roundAt = this.store.attempt(attempt.generation)?.roundAt;
				if (roundAt == null || after - roundAt >= CHECK_INTERVAL_MS) return this.hop(attempt, 0);
				if (this.spent >= MAX_API_REQUESTS) return this.pause(attempt);
				// Намерение записывается до запроса: output gate фиксирует запись раньше отправки,
				// поэтому повтор alarm после сбоя сверяет результат, а не отправляет запрос заново.
				this.store.setStage(attempt.generation, 'recheck', 0);
				this.store.recordMergeIntent(attempt.generation, row.repo, row.number, Date.now());
				outcome = await mergePullRequestSquash(this.env, this.githubToken(), row.repo, row.number, row.headSha, this.hooks);
			}

			if (outcome.kind === 'merged') {
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'merged', outcome.mergeSha || 'squash', Date.now());
				// Telegram не должен задерживать отправку первого PUT после фиксации намерения.
				if (this.hasBudget(1)) await this.syncCard(attempt.generation);
				continue;
			}
			if (outcome.kind === 'rejected') {
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', outcome.code, Date.now());
				return this.finishMerging(attempt, 'merge_rejected', `${pullReference(row)}: GitHub отклонил запрос`);
			}
			const reconciled = await this.reconcile(attempt, row);
			if (reconciled === 'postponed') return undefined;
			if (reconciled !== 'merged') return this.finishMerging(attempt, 'merge_unconfirmed', `${pullReference(row)}: результат не подтверждён`);
		}

		return this.finishMerging(attempt);
	}

	/**
	 * Сверка перед новым запросом после паузы: переход в Jira и состав группы по всем репозиториям,
	 * кроме уже слитых PR. Переход читается при каждом запуске; позиция обхода хранится только на время
	 * шага бюджета, а после сбоя или задержки раунд начинается с начала — как и сверка ожидания.
	 */
	private async revalidateMerge(attempt: AttemptRow): Promise<'ok' | 'stopped' | 'postponed'> {
		const check = await this.confirmCurrent(attempt);
		if (check.code !== 'ok') {
			if (check.code === 'transient') {
				await this.postpone(attempt, check.retryAfterMs, attempt.failures + 1);
				return 'postponed';
			}
			if (check.code === 'unavailable') {
				await this.finishMerging(attempt, 'jira_unavailable', REQUEST_WITHHELD_NOTE);
				return 'stopped';
			}
			await this.finishMerging(attempt, check.code === 'left' && check.leftStatus ? 'jira_left_status' : 'not_confirmed', REQUEST_WITHHELD_NOTE);
			return 'stopped';
		}
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) {
			await this.finishMerging(attempt, 'scope_changed', REQUEST_WITHHELD_NOTE);
			return 'stopped';
		}
		if (attempt.cursor === 0) this.store.setRound(attempt.generation, Date.now());
		const pending = this.store.pulls(attempt.generation).filter((row) => row.status !== 'merged').map(toSnapshot);
		for (let index = attempt.cursor; index < repositories.length; index++) {
			if (!this.hasBudget(1)) return this.hopMerge(attempt, index);
			const repo = repositories[index]!;
			const read = await this.listRepo(repo);
			if (!read.ok) {
				console.warn('jira merge: pull list failed', { generation: attempt.generation, repo, code: read.failure.code, transient: read.failure.kind === 'transient' });
				if (read.failure.kind === 'transient') {
					await this.postpone(attempt, read.failure.retryAfterMs, attempt.failures + 1);
					return 'postponed';
				}
				await this.finishMerging(attempt, 'github_error', `${repo}: чтение недоступно`);
				return 'stopped';
			}
			const note = groupChange(attempt.issueKey, read.listed, pending.filter((pull) => sameRepo(pull.repo, repo)));
			if (note !== null) {
				await this.finishMerging(attempt, 'group_changed', note);
				return 'stopped';
			}
			this.store.setStage(attempt.generation, 'recheck', index + 1);
		}
		// На запрос следующего PR нужны настройки, PR, два чтения CI и сам запрос: иначе продолжение со следующего срабатывания.
		if (!this.hasBudget(5)) return this.hopMerge(attempt, repositories.length);
		// Пагинация CI ещё может прервать этот шаг. Сбросим позицию только перед записью намерения.
		return 'ok';
	}

	/** Пауза внутри сверки перед запросом: позиция сохраняется, продолжение — на следующем срабатывании. */
	private async hopMerge(attempt: AttemptRow, cursor: number): Promise<'postponed'> {
		this.store.setStage(attempt.generation, 'recheck', cursor);
		await this.pause(attempt);
		return 'postponed';
	}

	/** Сверка результата по состоянию PR; успехом считается только слитый PR с тем же head SHA. */
	private async reconcile(attempt: AttemptRow, row: PullRow, final = false): Promise<'merged' | 'unconfirmed' | 'postponed'> {
		let pull: PullDetail;
		try {
			pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number, this.hooks);
		} catch (error) {
			const failure = githubFailure(error);
			if (!final && failure.kind === 'transient') {
				await this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return 'postponed';
			}
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'unconfirmed', failure.code, Date.now());
			return 'unconfirmed';
		}
		if (pull.merged && pull.headSha === row.headSha) {
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'merged', 'confirmed_by_read', Date.now());
			return 'merged';
		}
		// Только открытый PR с тем же SHA подтверждает, что эту версию можно проверить в новой попытке.
		if (!pull.merged && pull.state === 'open' && pull.headSha === row.headSha) {
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', 'confirmed_open', Date.now());
		} else {
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'unconfirmed', 'merge_unconfirmed', Date.now());
		}
		return 'unconfirmed';
	}

	private async finishMerging(attempt: AttemptRow, reason: StopReason = 'merge_unconfirmed', note: string = 'не все слияния подтверждены'): Promise<void> {
		// При отключении или истечении срока разрешена только последняя сверка уже отправленных запросов.
		const generation = attempt.generation;
		for (const row of this.store.pulls(generation)) {
			if (row.status === 'merging') await this.reconcile(attempt, row, true);
		}
		this.store.skipRemaining(generation, SKIPPED_DETAIL);
		const pulls = this.store.pulls(generation);
		const merged = pulls.filter((row) => row.status === 'merged').length;
		if (merged > 0 && merged === pulls.length) {
			this.store.finish(generation, 'succeeded', null, null, Date.now());
		} else {
			const phase = pulls.some((row) => row.status === 'unconfirmed') ? 'unconfirmed' : merged > 0 ? 'partial' : 'failed';
			this.store.finish(generation, phase, reason, note, Date.now());
		}
		await this.settle(generation);
	}

	private isExpired(attempt: AttemptRow, now: number): boolean {
		return now >= attempt.deadline;
	}

	private async expire(attempt: AttemptRow): Promise<void> {
		this.store.finish(attempt.generation, 'expired', null, null, Date.now());
		await this.settle(attempt.generation);
	}

	private async block(attempt: AttemptRow, reason: string, note: string | null, now: number): Promise<void> {
		this.store.finish(attempt.generation, 'blocked', reason, note, now);
		await this.settle(attempt.generation);
	}

	/** Следующая проверка с учётом задержки; повторы не продлевают срок ожидания. */
	private async postpone(attempt: AttemptRow, retryAfterMs: number | null, failures: number): Promise<void> {
		const now = Date.now();
		if (PRE_MERGE_PHASES.has(attempt.phase) && now >= attempt.deadline) return this.expire(attempt);
		// Задержка после сбоя обесценивает раунд: следующая проверка начинается с начала, а не с сохранённой позиции.
		if (attempt.phase === 'waiting') this.store.setRound(attempt.generation, null);
		if (attempt.phase === 'merging') this.store.setStage(attempt.generation, 'recheck', 0);
		this.store.postpone(attempt.generation, failures, now + backoffDelay(failures, retryAfterMs));
		await this.settle(attempt.generation);
	}

	/** Бюджет запросов исчерпан до конца шага: продолжение с сохранённой позиции на следующем срабатывании. */
	private async hop(attempt: AttemptRow, cursor: number): Promise<void> {
		this.store.setStage(attempt.generation, attempt.stage, cursor);
		await this.pause(attempt);
	}

	private async pause(attempt: AttemptRow): Promise<void> {
		this.store.postpone(attempt.generation, attempt.failures, Date.now());
		await this.settle(attempt.generation);
	}

	private async settle(generation: number): Promise<void> {
		await this.scheduleAlarm();
		await this.syncCard(generation);
	}

	/** Единственный alarm на задачу: ближайшая проверка активных попыток; без активных — alarm снимается. */
	private async scheduleAlarm(): Promise<void> {
		const desired = this.store.nextAlarmTime();
		const current = await this.ctx.storage.getAlarm();
		if (desired === null) {
			if (current !== null) await this.ctx.storage.deleteAlarm();
			return;
		}
		// Внутри обработчика alarm считается доставленным и читается как null.
		const time = Math.max(desired, Date.now() + ALARM_GRANULARITY_MS);
		if (current !== null && Math.abs(current - time) < ALARM_GRANULARITY_MS) return;
		await this.ctx.storage.setAlarm(time);
	}

	/** Доставка карточек сериализована: каждый запуск рендерит состояние на момент выполнения. */
	private syncCard(generation: number): Promise<void> {
		const run = this.cardChain.then(() => this.deliverCard(generation), () => this.deliverCard(generation));
		this.cardChain = run.catch(() => undefined);
		return run;
	}

	private async deliverCard(generation: number): Promise<void> {
		const attempt = this.store.attempt(generation);
		if (!attempt) return;
		if (this.spent >= MAX_EXTERNAL_REQUESTS && attempt.cardStatus !== 'failed') {
			this.store.setCardRetry(generation, Date.now() + ALARM_GRANULARITY_MS, attempt.cardEditFailures);
			await this.scheduleAlarm();
			return;
		}
		const rendered = renderCard(this.cardView(attempt, this.store.pulls(generation)));
		if (attempt.cardStatus === 'sent' && attempt.cardMessageId !== null) {
			// Текст в чате актуален; отложенный повтор, если он был, больше не нужен.
			if (attempt.cardHash === rendered.hash) {
				if (attempt.cardRetryAt !== null) this.store.setCardHash(generation, rendered.hash);
				return;
			}
			this.spent += 1;
			const delivery = await editCard(this.env, attempt.cardMessageId, rendered.text, rendered.buttons);
			// `not_modified`: текст в чате уже совпадает — достаточно запомнить новый хеш.
			if (delivery.ok || delivery.code === 'not_modified') {
				this.store.setCardHash(generation, rendered.hash);
				return;
			}
			console.warn('jira merge: card edit failed', { generation, code: delivery.code });
			if (!delivery.retry) {
				this.store.setCardFailed(generation);
				return;
			}
			// Повторяемый сбой переносится на alarm: попытка к этому моменту может быть уже завершена,
			// и без запланированного повтора чат остался бы без итога и кнопки Retry.
			const failures = attempt.cardEditFailures + 1;
			if (failures > CARD_RETRY_DELAYS_MS.length) {
				this.store.setCardFailed(generation);
				return;
			}
			this.store.setCardRetry(generation, Date.now() + CARD_RETRY_DELAYS_MS[failures - 1]!, failures);
			await this.scheduleAlarm();
			return;
		}
		if (attempt.cardStatus === 'failed') return;
		if (attempt.cardAttempts >= MAX_CARD_ATTEMPTS) {
			// Перезапуск после учёта последней отправки не должен оставлять просроченный retry_at.
			this.store.setCardFailed(generation);
			return;
		}
		this.store.countCardAttempt(generation);
		this.spent += 1;
		const delivery = await sendCard(this.env, rendered.text, rendered.buttons);
		if (delivery.ok) {
			this.store.setCardSent(generation, delivery.messageId, rendered.hash);
			return;
		}
		console.warn('jira merge: card send failed', { generation, code: delivery.code });
		if (!delivery.retry || attempt.cardAttempts + 1 >= MAX_CARD_ATTEMPTS) {
			this.store.setCardFailed(generation);
			return;
		}
		this.store.setCardRetry(generation, Date.now() + CARD_RETRY_DELAYS_MS[0]!, attempt.cardEditFailures);
		await this.scheduleAlarm();
	}

	private cardView(attempt: AttemptRow, pulls: PullRow[]): CardView {
		return {
			issueId: attempt.issueId,
			issueKey: attempt.issueKey,
			jiraBaseUrl: this.env.JIRA_BASE_URL,
			generation: attempt.generation,
			phase: attempt.phase,
			reason: attempt.reason,
			note: attempt.note,
			deadline: attempt.deadline,
			nextCheckAt: attempt.nextCheckAt,
			pulls: pulls.map((pull) => ({
				repo: pull.repo,
				number: pull.number,
				headRef: pull.headRef,
				headSha: pull.headSha,
				title: pull.title,
				status: pull.status,
				detail: pull.detail,
			})),
			retryable: this.retryable(attempt) && this.store.retriedFrom(attempt.generation) === null,
			cancellable: PRE_MERGE_PHASES.has(attempt.phase),
		};
	}
}
