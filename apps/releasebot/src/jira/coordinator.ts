// Координатор автослияния: один Durable Object на задачу Jira. Хранит попытки, подтверждает переход
// по истории Jira, фиксирует группу PR и их SHA, ждёт готовности по alarm и выполняет только
// squash-слияние с зафиксированным SHA. Решения принимаются лишь по свежим ответам API,
// а в журнал попадают только локальные коды ошибок.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { githubFailure } from '../github/http';
import {
	getCombinedStatus,
	getPullRequest,
	getRepositoryMergeSettings,
	listCheckRuns,
	listOpenPullRequestsToMaster,
	mergePullRequestSquash,
} from '../github/pulls';
import type { PullRequest } from '../github/pulls';
import { editCard, sendCard } from '../telegram/jiraMerge';
import { compareSnapshots, selectGroupPulls } from './branchKey';
import type { SnapshotPull } from './branchKey';
import { pullReference, renderCard } from './card';
import type { CardPhase, CardView } from './card';
import { fetchIssueHistory, fetchIssueSnapshot, jiraFailure } from './client';
import { JIRA_BASE_BRANCH, JIRA_TARGET_STATUS_ID, JiraMergeConfigError, MAX_GROUP_PULLS, isJiraMergeEnabled, parseRepositories, repositoriesScope } from './config';
import { eventKey } from './event';
import type { JiraTransitionEvent } from './event';
import { evaluateCi, evaluateGroup, evaluatePull } from './readiness';
import type { PullVerdict } from './readiness';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS, backoffDelay } from './schedule';
import { CoordinatorStore } from './store';
import type { AttemptRow, PullRow } from './store';
import { isTransitionCurrent, resolveTransition } from './transition';
import type { JiraHistoryEntry, JiraIssueSnapshot } from './transition';

const PRE_MERGE_PHASES: ReadonlySet<CardPhase> = new Set<CardPhase>(['verifying', 'discovering', 'waiting']);
const RETRYABLE_PHASES: ReadonlySet<CardPhase> = new Set<CardPhase>(['blocked', 'cancelled', 'expired']);
/** Хранимая история попыток задачи: более старые удаляются при создании новой попытки. */
const KEEP_ATTEMPTS = 10;
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Карточку доставляют не более двух раз за попытку и повторяют только при повторяемых ошибках. */
const MAX_CARD_ATTEMPTS = 2;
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

export type PressCode = 'cancelled' | 'retry_scheduled' | 'stale_generation' | 'wrong_message' | 'wrong_phase' | 'disabled' | 'configuration';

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

type StopReason = 'disabled' | 'precondition' | 'merge_rejected' | 'merge_unconfirmed' | 'github_error' | 'github_unavailable';

type JiraRead = { ok: true; issue: JiraIssueSnapshot; history: JiraHistoryEntry[] } | { ok: false };

function toSnapshot(pull: Pick<PullRow, 'repo' | 'number' | 'headSha'>): SnapshotPull {
	return { repo: pull.repo, number: pull.number, headSha: pull.headSha };
}

function attemptReason(row: PullRow): StopReason {
	if (row.status === 'unconfirmed') return 'merge_unconfirmed';
	if (row.resultCode === 'precondition' || row.resultCode === 'github_error') return row.resultCode;
	return 'merge_rejected';
}

/** Причина отказа прямо перед слиянием; 'retry' — GitHub ещё не готов ответить, null — можно сливать. */
function preconditionProblem(pull: PullRequest, headSha: string, squashAllowed: boolean): string | null {
	if (pull.headSha !== headSha) return 'появился новый коммит';
	if (pull.merged || pull.state !== 'open') return 'PR закрыт';
	if (pull.draft) return 'черновик';
	if (pull.baseRef !== JIRA_BASE_BRANCH) return 'изменена базовая ветка';
	if (pull.headRepo?.toLowerCase() !== pull.repo.toLowerCase()) return 'исходная ветка из форка';
	if (!squashAllowed) return 'squash запрещён настройками репозитория';
	if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'конфликт с master';
	if (pull.mergeable === null || pull.mergeableState === null || pull.mergeableState === 'unknown') return 'retry';
	if (pull.mergeableState === 'blocked' || pull.mergeableState === 'unstable') return 'retry';
	return null;
}

export class JiraMergeCoordinator extends DurableObject<Env> {
	private readonly store: CoordinatorStore;
	private cardChain: Promise<void> = Promise.resolve();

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
		const now = Date.now();
		// Запись события и попытки выполняется без ожидания между ними, поэтому повторная доставка
		// не может создать вторую попытку; ответ webhook отправляется только после сохранения.
		if (!this.store.insertEvent(key, event.issueId, event.issueKey, event.transitionedAt, event.fromStatusId, event.toStatusId, now)) {
			return { accepted: false, reason: 'duplicate', generation: this.store.eventGeneration(key) };
		}
		const generation = this.store.latestGeneration() + 1;
		this.store.setIssue(event.issueId, event.issueKey);
		this.store.insertAttempt({
			generation,
			transitionedAt: event.transitionedAt,
			fromStatusId: event.fromStatusId,
			changelogId: event.changelogId ?? null,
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

	/** Cancel: отменяет ожидание до начала слияний; кнопка должна относиться к последней попытке и её сообщению. */
	async cancel(press: MergePress): Promise<MergePressResult> {
		const attempt = this.latestAttempt(press.generation);
		if (!attempt) return { applied: false, code: 'stale_generation' };
		if (attempt.cardMessageId === null || attempt.cardMessageId !== press.messageId) return { applied: false, code: 'wrong_message' };
		if (!PRE_MERGE_PHASES.has(attempt.phase)) return { applied: false, code: 'wrong_phase' };
		if (!this.store.cancelWaiting(attempt.generation, 'user', Date.now())) return { applied: false, code: 'wrong_phase' };
		await this.settle(attempt.generation);
		return { applied: true, code: 'cancelled', generation: attempt.generation };
	}

	/** Retry: новая попытка с новой сверкой Jira, снимком, карточкой и сроком; двойное нажатие даёт одну попытку. */
	async retry(press: MergePress): Promise<MergePressResult> {
		const attempt = this.latestAttempt(press.generation);
		if (!attempt) return { applied: false, code: 'stale_generation' };
		if (attempt.cardMessageId === null || attempt.cardMessageId !== press.messageId) return { applied: false, code: 'wrong_message' };
		if (!this.retryable(attempt)) return { applied: false, code: 'wrong_phase' };
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) return { applied: false, code: 'disabled' };
		const repositories = this.repositories();
		if (repositories === null) return { applied: false, code: 'configuration' };

		const now = Date.now();
		const generation = attempt.generation + 1;
		this.store.insertAttempt({
			generation,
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
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) {
			await this.stopDisabled();
		} else {
			const now = Date.now();
			for (const generation of this.store.activeGenerations(now)) {
				try {
					await this.process(generation, now);
				} catch (error) {
					// Неожиданный сбой не должен глушить попытку: логируем код и переносим проверку.
					console.error('jira merge: attempt processing failed', { generation, code: error instanceof Error ? error.name : 'unknown' });
					const attempt = this.store.attempt(generation);
					if (attempt) await this.postpone(attempt, null, attempt.failures + 1);
				}
			}
		}
		await this.scheduleAlarm();
	}

	private latestAttempt(generation: number): AttemptRow | null {
		if (generation !== this.store.latestGeneration()) return null;
		return this.store.attempt(generation) ?? null;
	}

	/** Retry доступен, когда ни один PR не слит: новая попытка заново снимет актуальную группу. */
	private retryable(attempt: AttemptRow): boolean {
		return RETRYABLE_PHASES.has(attempt.phase) || (attempt.phase === 'failed' && !this.store.hasMergedPull(attempt.generation));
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
				return this.recheck(attempt);
			case 'merging':
				return this.mergeRemaining(attempt);
			default:
				return undefined;
		}
	}

	/** Выключенная интеграция останавливает все активные попытки сразу, не дожидаясь расписания. */
	private async stopDisabled(): Promise<void> {
		const now = Date.now();
		for (const generation of this.store.allActiveGenerations()) {
			const attempt = this.store.attempt(generation);
			if (!attempt) continue;
			if (PRE_MERGE_PHASES.has(attempt.phase)) {
				this.store.cancelWaiting(generation, 'disabled', now);
				await this.syncCard(generation);
			} else if (attempt.phase === 'merging') {
				await this.stopMerging(attempt, 'disabled', 'автослияние выключено', now);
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

	private async discover(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) return this.block(attempt, 'scope_changed', null, now);

		const found = await this.enumerate(attempt, repositories);
		if (found === null) return undefined;
		const group = selectGroupPulls(found, attempt.issueKey);
		if (group.length === 0) return this.block(attempt, 'no_pulls', null, Date.now());
		if (group.length > MAX_GROUP_PULLS) return this.block(attempt, 'too_many_pulls', null, Date.now());
		if (!this.store.startWaiting(attempt.generation, Date.now())) {
			await this.settle(attempt.generation);
			return undefined;
		}
		this.store.insertPulls(
			attempt.generation,
			group.map((pull) => ({ repo: pull.repo, number: pull.number, headRef: pull.headRef, headSha: pull.headSha, title: pull.title })),
		);
		await this.syncCard(attempt.generation);
		const waiting = this.store.attempt(attempt.generation);
		if (waiting) await this.evaluateRound(waiting);
	}

	/** Раунд ожидания: Jira, область поиска и неизменность группы, затем готовность каждого PR. */
	private async recheck(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		const jira = await this.readJira(attempt);
		if (!jira.ok) return undefined;
		if (!isTransitionCurrent(jira.issue, jira.history, attempt.transitionId ?? '')) {
			const left = jira.issue.statusId !== JIRA_TARGET_STATUS_ID;
			console.warn('jira merge: transition no longer current', { generation: attempt.generation, code: left ? 'jira_left_status' : 'not_confirmed' });
			return this.block(attempt, left ? 'jira_left_status' : 'not_confirmed', null, Date.now());
		}
		const repositories = this.repositories();
		if (repositories === null || repositoriesScope(repositories) !== attempt.scope) return this.block(attempt, 'scope_changed', null, Date.now());

		const found = await this.enumerate(attempt, repositories);
		if (found === null) return undefined;
		const changes = compareSnapshots(this.store.pulls(attempt.generation).map(toSnapshot), selectGroupPulls(found, attempt.issueKey).map(toSnapshot));
		if (changes.length > 0) {
			const first = changes[0];
			return this.block(attempt, 'group_changed', `${pullReference(first)}: ${first.detail}`, Date.now());
		}
		const waiting = this.store.attempt(attempt.generation);
		if (waiting?.phase === 'waiting') await this.evaluateRound(waiting);
	}

	/** Все разрешённые репозитории; null — чтение не завершено (попытка перенесена или остановлена). */
	private async enumerate(attempt: AttemptRow, repositories: string[]): Promise<PullRequest[] | null> {
		const found: PullRequest[] = [];
		for (const repo of repositories) {
			try {
				found.push(...(await listOpenPullRequestsToMaster(this.env, this.githubToken(), repo)));
			} catch (error) {
				const failure = githubFailure(error);
				console.warn('jira merge: pull list failed', { generation: attempt.generation, repo, code: failure.code, transient: failure.kind === 'transient' });
				if (failure.kind === 'transient') await this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				else await this.block(attempt, 'search_incomplete', `${repo}: чтение недоступно`, Date.now());
				return null;
			}
		}
		return found;
	}

	private async readJira(attempt: AttemptRow): Promise<JiraRead> {
		try {
			const [issue, history] = await Promise.all([fetchIssueSnapshot(this.env, attempt.issueKey), fetchIssueHistory(this.env, attempt.issueKey)]);
			return { ok: true, issue, history };
		} catch (error) {
			const failure = jiraFailure(error);
			console.warn('jira merge: jira read failed', { generation: attempt.generation, code: failure.message, transient: failure.transient });
			if (failure.transient) await this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
			else await this.block(attempt, 'jira_unavailable', null, Date.now());
			return { ok: false };
		}
	}

	/** Оценивает готовность каждого PR; блокировка важнее ожидания, а любые ошибки не дают слить по устаревшим данным. */
	private async evaluateRound(attempt: AttemptRow): Promise<void> {
		const rows = this.store.pulls(attempt.generation);
		for (const repo of new Set(rows.map((row) => row.repo))) {
			if (this.store.hasRepositorySettings(attempt.generation, repo)) continue;
			try {
				const settings = await getRepositoryMergeSettings(this.env, this.githubToken(), repo);
				this.store.saveSquashAllowed(attempt.generation, repo, settings.allowSquashMerge && !settings.archived);
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return this.block(attempt, 'github_error', `${repo}: чтение недоступно`, Date.now());
			}
		}

		const verdicts: PullVerdict[] = [];
		for (const row of rows) {
			let verdict: PullVerdict;
			try {
				const pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number);
				if (pull.headSha !== row.headSha) {
					await this.syncCard(attempt.generation);
					return this.block(attempt, 'group_changed', `${pullReference(row)}: появился новый коммит`, Date.now());
				}
				const [runs, combined] = await Promise.all([
					listCheckRuns(this.env, this.githubToken(), row.repo, row.headSha),
					getCombinedStatus(this.env, this.githubToken(), row.repo, row.headSha),
				]);
				verdict = evaluatePull({ pull, ci: evaluateCi(runs, combined), squashAllowed: this.store.squashAllowed(attempt.generation, row.repo) });
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				this.store.setPullStatus(attempt.generation, row.repo, row.number, 'blocked', 'не удалось прочитать PR');
				return this.block(attempt, 'github_error', `${pullReference(row)}: чтение недоступно`, Date.now());
			}
			verdicts.push(verdict);
			this.store.setPullStatus(attempt.generation, row.repo, row.number, verdict.state, verdict.state === 'ready' ? null : verdict.detail);
		}

		const group = evaluateGroup(verdicts);
		if (group.state === 'blocked') {
			const row = rows[verdicts.findIndex((verdict) => verdict.state === 'blocked')];
			return this.block(attempt, group.reason, `${pullReference(row)}: ${group.detail}`, Date.now());
		}
		// Во время чтения GitHub попытку могли отменить: тогда никакого слияния.
		const fresh = this.store.attempt(attempt.generation);
		if (!fresh || fresh.phase !== 'waiting') return this.syncCard(attempt.generation);
		if (group.state === 'waiting') return this.postpone(fresh, null, 0);
		await this.startMerging(fresh);
	}

	private async startMerging(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (this.isExpired(attempt, now)) return this.expire(attempt);
		if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) {
			this.store.cancelWaiting(attempt.generation, 'disabled', now);
			return this.settle(attempt.generation);
		}
		// Синхронная заявка решает гонку с Cancel: после неё отменить попытку нельзя.
		if (!this.store.claimMerging(attempt.generation, now, now + CHECK_INTERVAL_MS)) return this.settle(attempt.generation);
		await this.syncCard(attempt.generation);
		const claimed = this.store.attempt(attempt.generation);
		if (claimed) await this.mergeRemaining(claimed);
	}

	/** Сливает PR группы по порядку; намерение каждого запроса фиксируется до его отправки. */
	private async mergeRemaining(attempt: AttemptRow): Promise<void> {
		const now = Date.now();
		if (now >= attempt.startedAt + MERGE_COMPLETION_MS) return this.stopMerging(attempt, 'github_unavailable', 'превышено время завершения', now);

		for (const row of this.store.pulls(attempt.generation)) {
			if (row.status === 'merged' || row.status === 'skipped') continue;
			if (row.status === 'failed' || row.status === 'unconfirmed') {
				return this.stopMerging(attempt, attemptReason(row), `${pullReference(row)}: ${row.status === 'unconfirmed' ? 'результат не подтверждён' : 'слияние отклонено'}`, now);
			}
			// Ранее отправленный запрос без результата: сначала сверяем фактическое состояние PR и никогда не повторяем вслепую.
			if (row.status === 'merging') {
				const reconciled = await this.reconcile(attempt, row);
				if (reconciled === 'postponed') return undefined;
				if (reconciled !== 'merged') return this.stopMerging(attempt, 'merge_unconfirmed', `${pullReference(row)}: результат не подтверждён`, now);
				continue;
			}
			if (!isJiraMergeEnabled(this.env.JIRA_MERGE_ENABLED)) return this.stopMerging(attempt, 'disabled', 'автослияние выключено', now);

			// Свежие предусловия: настройки репозитория, состояние PR и неизменность SHA с момента проверки.
			let pull: PullRequest;
			let squashAllowed: boolean;
			try {
				const settings = await getRepositoryMergeSettings(this.env, this.githubToken(), row.repo);
				pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number);
				squashAllowed = settings.allowSquashMerge && !settings.archived;
			} catch (error) {
				const failure = githubFailure(error);
				if (failure.kind === 'transient') return this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', 'github_error', Date.now());
				return this.stopMerging(attempt, 'github_error', `${pullReference(row)}: чтение недоступно`, Date.now());
			}
			const problem = preconditionProblem(pull, row.headSha, squashAllowed);
			if (problem === 'retry') return this.postpone(attempt, null, attempt.failures);
			if (problem !== null) {
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', 'precondition', Date.now());
				return this.stopMerging(attempt, 'precondition', `${pullReference(row)}: ${problem}`, Date.now());
			}

			// Намерение записывается до запроса: output gate фиксирует запись раньше отправки,
			// поэтому повтор alarm после сбоя сверяет результат, а не отправляет запрос заново.
			this.store.recordMergeIntent(attempt.generation, row.repo, row.number, Date.now());
			const outcome = await mergePullRequestSquash(this.env, this.githubToken(), row.repo, row.number, row.headSha);
			if (outcome.kind === 'merged') {
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'merged', outcome.mergeSha || 'squash', Date.now());
				continue;
			}
			if (outcome.kind === 'rejected') {
				this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'failed', outcome.code, Date.now());
				return this.stopMerging(attempt, 'merge_rejected', `${pullReference(row)}: GitHub отклонил запрос`, Date.now());
			}
			const reconciled = await this.reconcile(attempt, row);
			if (reconciled === 'postponed') return undefined;
			if (reconciled !== 'merged') return this.stopMerging(attempt, 'merge_unconfirmed', `${pullReference(row)}: результат не подтверждён`, now);
		}

		const finished = this.store.pulls(attempt.generation).every((row) => row.status === 'merged');
		if (finished) {
			this.store.finish(attempt.generation, 'succeeded', null, null, Date.now());
			await this.settle(attempt.generation);
			return undefined;
		}
		return this.stopMerging(attempt, 'merge_unconfirmed', 'не все слияния подтверждены', Date.now());
	}

	/** Сверка результата по состоянию PR; успехом считается только слитый PR с тем же head SHA. */
	private async reconcile(attempt: AttemptRow, row: PullRow): Promise<'merged' | 'unconfirmed' | 'postponed'> {
		const now = Date.now();
		let pull: PullRequest;
		try {
			pull = await getPullRequest(this.env, this.githubToken(), row.repo, row.number);
		} catch (error) {
			const failure = githubFailure(error);
			if (failure.kind === 'transient') {
				await this.postpone(attempt, failure.retryAfterMs, attempt.failures + 1);
				return 'postponed';
			}
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'unconfirmed', failure.code, now);
			return 'unconfirmed';
		}
		if (pull.merged && pull.headSha === row.headSha) {
			this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'merged', 'confirmed_by_read', now);
			return 'merged';
		}
		// PR не слит: запрос не подтверждён. Повторить его может только новая попытка после полной сверки.
		this.store.recordMergeResult(attempt.generation, row.repo, row.number, 'unconfirmed', 'merge_unconfirmed', now);
		return 'unconfirmed';
	}

	private async stopMerging(attempt: AttemptRow, reason: StopReason, note: string, now: number): Promise<void> {
		this.store.skipRemaining(attempt.generation, SKIPPED_DETAIL);
		this.store.finish(attempt.generation, this.store.hasMergedPull(attempt.generation) ? 'partial' : 'failed', reason, note, now);
		await this.settle(attempt.generation);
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
		this.store.postpone(attempt.generation, failures, now + backoffDelay(failures, retryAfterMs));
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
		const rendered = renderCard(this.cardView(attempt, this.store.pulls(generation)));
		if (attempt.cardStatus === 'sent' && attempt.cardMessageId !== null) {
			if (attempt.cardHash === rendered.hash) return;
			const delivery = await editCard(this.env, attempt.cardMessageId, rendered.text, rendered.buttons);
			// `not_modified`: текст в чате уже совпадает — достаточно запомнить новый хеш.
			if (delivery.ok || delivery.code === 'not_modified') {
				this.store.setCardHash(generation, rendered.hash);
				return;
			}
			console.warn('jira merge: card edit failed', { generation, code: delivery.code });
			if (!delivery.retry) this.store.setCardFailed(generation);
			return;
		}
		if (attempt.cardStatus === 'failed' || attempt.cardAttempts >= MAX_CARD_ATTEMPTS) return;
		this.store.countCardAttempt(generation);
		const delivery = await sendCard(this.env, rendered.text, rendered.buttons);
		if (delivery.ok) {
			this.store.setCardSent(generation, delivery.messageId, rendered.hash);
			return;
		}
		console.warn('jira merge: card send failed', { generation, code: delivery.code });
		if (!delivery.retry || attempt.cardAttempts + 1 >= MAX_CARD_ATTEMPTS) this.store.setCardFailed(generation);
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
			retryable: this.retryable(attempt),
			cancellable: PRE_MERGE_PHASES.has(attempt.phase),
		};
	}
}
