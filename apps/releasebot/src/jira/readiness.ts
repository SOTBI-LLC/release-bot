import { JIRA_BASE_BRANCH } from './config';

export interface CheckRun {
	app?: { slug?: string } | null;
	pull_requests?: { number: number }[];
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
}

export interface CommitStatus {
	id: number;
	context: string;
	state: string;
	updatedAt: number;
}

export interface CombinedStatus {
	state: string;
	totalCount: number;
	statuses: CommitStatus[];
}

export type CiVerdict = { state: 'passed' } | { state: 'running'; detail: string } | { state: 'unknown' } | { state: 'failed'; detail: string };

// `stale` — результат заменён повторным запуском; учитывается только последний запуск с тем же именем.
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
const FAILED_STATUS_STATES = new Set(['failure', 'error']);

function latestByIdentity<T>(items: T[], identity: (item: T) => string, order: (item: T) => number): T[] {
	const latest = new Map<string, T>();
	for (const item of items) {
		const key = identity(item);
		const current = latest.get(key);
		if (!current || order(item) > order(current)) latest.set(key, item);
	}
	return [...latest.values()];
}

// Имена заданий в deploy.yaml и deploy-dynamic.yaml, включая вызываемые workflows.
// Вспомогательные проверки могут блокировать группу, но сами по себе не подтверждают CI.
const CI_JOB = /^(?:ci|lint|test|build(?: & push image)?)(?:$|\s*\/)/i;

function confirmsCi(run: CheckRun, pullNumber?: number): boolean {
	if (run.conclusion !== 'success' || !CI_JOB.test(run.name)) return false;
	if (run.app !== undefined && run.app?.slug !== 'github-actions') return false;
	return pullNumber === undefined || run.pull_requests === undefined || run.pull_requests.some((pr) => pr.number === pullNumber);
}

/**
 * Оценивает CI проверяемой версии по Check Runs и сводному статусу коммита. Успех подтверждается только
 * явным успешным результатом (Check Run или статус коммита); `skipped`, `neutral` и `stale` ничего не
 * доказывают. При наличии контекстов учитывается сводный `state`: он агрегирует все страницы, а
 * отрицательный результат на непрочитанной странице всё равно блокирует. Пустые commit statuses при
 * успешных Actions — норма, а отсутствие любых данных — неизвестное состояние, а не успех.
 */
export function evaluateCi(checkRuns: CheckRun[], combined: CombinedStatus, pullNumber?: number): CiVerdict {
	const runs = latestByIdentity(
		checkRuns.filter((run) => run.conclusion !== 'stale'),
		(run) => JSON.stringify([run.app?.slug, run.name, run.pull_requests?.some((pr) => pr.number === pullNumber)]),
		(run) => run.id,
	);
	const statuses = latestByIdentity(
		combined.statuses,
		(status) => status.context,
		(status) => status.updatedAt || status.id,
	);
	const hasContexts = combined.totalCount > 0;

	const failures = [
		...runs.filter((run) => run.status === 'completed' && run.conclusion !== null && FAILED_CHECK_CONCLUSIONS.has(run.conclusion)).map((run) => `${run.name}: ${run.conclusion}`),
		...statuses.filter((status) => FAILED_STATUS_STATES.has(status.state)).map((status) => `${status.context}: ${status.state}`),
	];
	if (failures.length > 0) return { state: 'failed', detail: failures.join(', ') };
	if (hasContexts && FAILED_STATUS_STATES.has(combined.state)) return { state: 'failed', detail: `сводный статус коммита: ${combined.state}` };

	const running = [
		...runs.filter((run) => run.status !== 'completed' || run.conclusion === null).map((run) => run.name),
		...statuses.filter((status) => status.state === 'pending').map((status) => status.context),
	];
	if (running.length > 0) return { state: 'running', detail: running.join(', ') };
	if (hasContexts && combined.state === 'pending') return { state: 'running', detail: 'сводный статус коммита: pending' };

	const succeeded = runs.some((run) => confirmsCi(run, pullNumber)) || statuses.some((status) => status.state === 'success' && CI_JOB.test(status.context));
	return succeeded ? { state: 'passed' } : { state: 'unknown' };
}

export interface PullReadinessInput {
	pull: {
		state: string;
		merged: boolean;
		draft: boolean;
		baseRef: string;
		repo: string;
		headRepo: string | null;
		mergeable: boolean | null;
		mergeableState: string | null;
	};
	ci: CiVerdict;
	squashAllowed: boolean;
}

export type WaitReason = 'ci_running' | 'ci_unknown' | 'mergeability' | 'rules' | 'unstable';
export type BlockReason = 'draft' | 'base_changed' | 'fork' | 'closed' | 'squash_disabled' | 'conflict' | 'ci_failed';

export type PullVerdict = { state: 'ready' } | { state: 'waiting'; reason: WaitReason; detail: string } | { state: 'blocked'; reason: BlockReason; detail: string };

/**
 * Готовность одного PR: открыт, не черновик, из того же репозитория, без конфликтов,
 * squash разрешён, CI проверенной версии успешен и GitHub не запрещает слияние.
 * Ревью и актуальность относительно master требуются только если их требует сам GitHub
 * (`mergeable_state === 'blocked'`); отставание ветки само по себе не препятствует.
 */
export function evaluatePull({ pull, ci, squashAllowed }: PullReadinessInput): PullVerdict {
	if (pull.draft) return { state: 'blocked', reason: 'draft', detail: 'черновик' };
	if (pull.baseRef !== JIRA_BASE_BRANCH) return { state: 'blocked', reason: 'base_changed', detail: `базовая ветка ${pull.baseRef}` };
	if (pull.headRepo === null || pull.headRepo.toLowerCase() !== pull.repo.toLowerCase()) {
		return { state: 'blocked', reason: 'fork', detail: 'исходная ветка из другого репозитория (форк)' };
	}
	if (!squashAllowed) return { state: 'blocked', reason: 'squash_disabled', detail: 'squash запрещён настройками репозитория' };
	if (pull.merged || pull.state !== 'open') return { state: 'blocked', reason: 'closed', detail: 'PR закрыт' };
	if (pull.mergeable === false || pull.mergeableState === 'dirty') {
		return { state: 'blocked', reason: 'conflict', detail: 'конфликт с master' };
	}
	if (ci.state === 'failed') return { state: 'blocked', reason: 'ci_failed', detail: `CI: ${ci.detail}` };
	if (ci.state === 'running') return { state: 'waiting', reason: 'ci_running', detail: `CI выполняется: ${ci.detail}` };
	if (ci.state === 'unknown') return { state: 'waiting', reason: 'ci_unknown', detail: 'нет результатов CI для этой версии' };
	if (pull.mergeable === null || pull.mergeable === undefined || pull.mergeableState === null || pull.mergeableState === 'unknown') {
		return { state: 'waiting', reason: 'mergeability', detail: 'GitHub вычисляет возможность слияния' };
	}
	if (pull.mergeableState === 'blocked') {
		return { state: 'waiting', reason: 'rules', detail: 'ожидает обязательного одобрения или правил GitHub' };
	}
	if (pull.mergeableState === 'unstable') return { state: 'waiting', reason: 'unstable', detail: 'есть непрошедший статус коммита' };
	return { state: 'ready' };
}

export type GroupVerdict = { state: 'ready' } | { state: 'waiting' } | { state: 'blocked'; reason: BlockReason; detail: string };

/** При сочетании причин блокирующая важнее ожидания: один заблокированный PR останавливает всю группу. */
export function evaluateGroup(verdicts: PullVerdict[]): GroupVerdict {
	const blocked = verdicts.find((verdict): verdict is Extract<PullVerdict, { state: 'blocked' }> => verdict.state === 'blocked');
	if (blocked) return { state: 'blocked', reason: blocked.reason, detail: blocked.detail };
	return verdicts.some((verdict) => verdict.state === 'waiting') ? { state: 'waiting' } : { state: 'ready' };
}
