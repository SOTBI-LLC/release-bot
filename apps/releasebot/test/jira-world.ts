import type { JiraHistoryEntry } from '../src/jira/transition';
import { transitionEvent } from './jira-history';

// Имитация внешних API для тестов автослияния: GitHub, Jira и Telegram отвечают по URL,
// каждое обращение записывается, чтобы проверять адреса, тела и отсутствие лишних запросов.
// Форма ответов повторяет реальный API: элемент списка PR не содержит merged, mergeable
// и mergeable_state — они есть только в ответе на чтение отдельного PR.
// Управляемые часы в будущем: alarm, запланированный на NOW + 1с, не срабатывает сам до вызова runDurableObjectAlarm.
export const NOW = Date.parse('2033-05-18T09:00:00+03:00');
export const ORG = 'SOTBI-LLC';
export const REPOSITORIES = ['sotbisrv', 'timetable', 'motivation', 'parser1c', 'reporter', 'excelgen', 'notifier'].map((name) => `${ORG}/${name}`);
export const SOTBISRV = `${ORG}/sotbisrv`;
export const TIMETABLE = `${ORG}/timetable`;
export const EXCELGEN = `${ORG}/excelgen`;
export const MINUTE = 60 * 1000;

export const ISSUE_IDS = { first: '10194' } as const;
let issueCounter = 30000;
/** Уникальный ID задачи для каждого теста: свой Durable Object и своя имитация Jira. */
export function nextIssueId(): string {
	issueCounter += 1;
	return String(issueCounter);
}

/** Детерминированный SHA в формате Git (40 hex) для читаемых именований в тестах. */
export function gitSha(seed: string): string {
	let hash = 0x811c9dc5;
	for (const char of seed) {
		hash ^= char.charCodeAt(0);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	let out = '';
	for (let round = 0; round < 10; round++) {
		hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
		out += hash.toString(16).padStart(8, '0');
	}
	return out.slice(0, 40);
}

export const SHA_SRV = gitSha('srv');
export const SHA_TT = gitSha('tt');
export const SHA_SRV_2 = gitSha('srv-2');
export const SHA_TT_2 = gitSha('tt-2');
export const SHA_TT_9 = gitSha('tt9');
export const SHA_12 = gitSha('12');
export const SHA_13 = gitSha('13');
export const SHA_NEW = gitSha('new');
/** SHA коммита слияния, который имитация возвращает для PR с данным номером. */
export const mergeSha = (number: number): string => gitSha(`merge-${number}`);

export interface PullState {
	number: number;
	title: string;
	state: 'open' | 'closed';
	draft: boolean;
	merged: boolean;
	mergeable: boolean | null;
	mergeableState: string | null;
	headRef: string;
	headSha: string;
	headRepo: string | null;
	baseRef: string;
}

export interface Call {
	method: string;
	url: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

export type MergeMode = 'ok' | 'reject' | 'sha_mismatch' | 'network' | 'network_after_merge';
export type Outage = '503' | 'network' | '401' | '403_rate_limit';

type Check = { id: number; name: string; status: string; conclusion: string | null };
type Status = { id: number; context: string; state: string; updated_at: string };
type Settings = { allow_squash_merge: boolean; archived: boolean };

/** Время Jira в формате реального API: ISO 8601 с offset вида `+0300`. */
export function jiraTime(timestamp: number): string {
	const local = new Date(timestamp + 3 * 60 * MINUTE);
	return local.toISOString().replace('Z', '+0300');
}

function outage(kind: Outage): Response {
	if (kind === 'network') throw new Error('network error: simulated');
	if (kind === '503') return Response.json({ message: 'Service Unavailable' }, { status: 503, headers: { 'Retry-After': '120' } });
	if (kind === '403_rate_limit') {
		return Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'Retry-After': '200', 'X-RateLimit-Remaining': '0' } });
	}
	return Response.json({ message: 'Unauthorized' }, { status: 401 });
}

/** Элемент списка PR: полей merged, mergeable и mergeable_state здесь нет. */
function pullListItemJson(repo: string, pull: PullState) {
	return {
		number: pull.number,
		title: pull.title,
		state: pull.state,
		draft: pull.draft,
		head: { ref: pull.headRef, sha: pull.headSha, repo: pull.headRepo ? { full_name: pull.headRepo } : null },
		base: { ref: pull.baseRef, repo: { full_name: repo } },
	};
}

/** Отдельный PR: дополнительно вычисленные GitHub поля возможности слияния. */
function pullDetailJson(repo: string, pull: PullState) {
	return { ...pullListItemJson(repo, pull), merged: pull.merged, mergeable: pull.mergeable, mergeable_state: pull.mergeableState };
}

const FAILED_STATUS = new Set(['error', 'failure']);

/** Сводный статус, как его агрегирует GitHub по последнему статусу каждого контекста. */
function aggregateStatus(statuses: Status[], override: string | null): string {
	if (override !== null) return override;
	if (statuses.some((status) => FAILED_STATUS.has(status.state))) return 'failure';
	if (statuses.length === 0 || statuses.some((status) => status.state === 'pending')) return 'pending';
	return 'success';
}

export class World {
	readonly pulls = new Map<string, PullState[]>();
	readonly checks = new Map<string, Check[]>();
	readonly statuses = new Map<string, Status[]>();
	readonly repositories = new Map<string, Settings>();
	readonly calls: Call[] = [];
	readonly messages: { message_id: number; chat: { id: number }; text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
	issue: { id: string; key: string; projectKey: string; statusId: string; statusName: string } = { id: ISSUE_IDS.first, key: 'BH-1942', projectKey: 'BH', statusId: '10500', statusName: 'Ready to PROD' };
	/** Дополнительные задачи с той же историей: для проверки независимости координаторов. */
	readonly otherIssues = new Map<string, { id: string; statusId: string }>();
	history: JiraHistoryEntry[] = [];
	/** Максимум записей в странице истории независимо от запрошенного maxResults — для проверки пагинации. */
	historyPageLimit = 100;
	listPageSize = 100;
	/** Потолок размера страницы статусов и проверок независимо от per_page — для проверки пагинации. */
	pageCap: number | null = null;
	failingListPage: number | null = null;
	/** Ответ сводного статуса, отличный от агрегата по статусам: для проверки противоречивых ответов. */
	statusAggregate: string | null = null;
	jiraOutage: Outage | null = null;
	githubOutage: Outage | null = null;
	telegramOutage: 'network' | 'not_modified' | '400' | null = null;
	mergeMode: MergeMode = 'ok';
	mergeQueue: MergeMode[] = [];
	/** Вызывается до обработки каждого запроса: имитация событий, случившихся во время чтения API. */
	onRequest: ((call: Call) => Promise<void> | void) | null = null;
	private nextMessageId = 500;
	private nextCheckId = 1;

	constructor() {
		for (const repo of REPOSITORIES) {
			this.pulls.set(repo, []);
			this.repositories.set(repo, { allow_squash_merge: true, archived: false });
		}
	}

	/** Задача BH-1942 после первого входа в Ready to PROD: история и статус согласованы с событием. */
	useFirstEntryHistory(): this {
		const entered = transitionEvent().transitionedAt;
		this.history = [
			{ id: '58940', created: entered - 3 * 60 * MINUTE, items: [{ field: 'status', fieldId: 'status', from: '3', to: '10100' }] },
			{ id: '58957', created: entered, items: [{ field: 'status', fieldId: 'status', from: '10100', to: '10500' }] },
		];
		return this;
	}

	addPull(repo: string, overrides: Partial<PullState> & Pick<PullState, 'number' | 'headRef'>, sha = gitSha(String(overrides.number))): PullState {
		const pull: PullState = {
			title: `PR ${overrides.number}`,
			state: 'open',
			draft: false,
			merged: false,
			mergeable: true,
			mergeableState: 'clean',
			headRepo: repo,
			baseRef: 'master',
			headSha: sha,
			...overrides,
		};
		this.pulls.get(repo)!.push(pull);
		return pull;
	}

	findPull(repo: string, number: number): PullState | undefined {
		return this.pulls.get(repo)?.find((pull) => pull.number === number);
	}

	setChecks(repo: string, sha: string, runs: [name: string, status: string, conclusion?: string | null][]): void {
		this.checks.set(`${repo}@${sha}`, runs.map(([name, status, conclusion]) => ({ id: this.nextCheckId++, name, status, conclusion: conclusion ?? null })));
	}

	passCi(repo: string, sha: string): void {
		this.setChecks(repo, sha, [['CI / build', 'completed', 'success']]);
	}

	handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? 'GET';
		const text = typeof init?.body === 'string' ? init.body : null;
		const body = text ? JSON.parse(text) : null;
		const headers = init?.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init?.headers as Record<string, string> | undefined) };
		this.calls.push({ method, url: url.toString(), path: url.pathname, headers, body });
		await this.onRequest?.(this.calls.at(-1)!);
		if (url.hostname === 'api.github.com') return this.github(method, url, body);
		if (url.hostname === 'bazys.atlassian.net') return this.jira(url);
		if (url.hostname === 'api.telegram.org') return this.telegram(url, body);
		throw new Error(`unexpected request to ${url.hostname}`);
	};

	private github(method: string, url: URL, body: unknown): Response {
		if (this.githubOutage) return outage(this.githubOutage);
		const [, owner, name, ...rest] = url.pathname.split('/').filter(Boolean);
		const repo = `${owner}/${name}`;
		if (rest.length === 0) {
			const settings = this.repositories.get(repo);
			return settings
				? Response.json({ full_name: repo, default_branch: 'master', allow_squash_merge: settings.allow_squash_merge, archived: settings.archived })
				: Response.json({ message: 'Not Found' }, { status: 404 });
		}
		if (rest[0] === 'pulls' && rest.length === 1 && method === 'GET') return this.listPulls(repo, url);
		if (rest[0] === 'pulls' && rest[2] === 'merge' && method === 'PUT') return this.merge(repo, Number(rest[1]), body);
		if (rest[0] === 'pulls' && rest.length === 2) {
			const pull = this.findPull(repo, Number(rest[1]));
			return pull ? Response.json(pullDetailJson(repo, pull)) : Response.json({ message: 'Not Found' }, { status: 404 });
		}
		if (rest[0] === 'commits' && rest[2] === 'check-runs') {
			const runs = this.checks.get(`${repo}@${rest[1]}`) ?? [];
			const { items, headers } = this.page(runs, url);
			return Response.json({ total_count: runs.length, check_runs: items }, { headers });
		}
		if (rest[0] === 'commits' && rest[2] === 'status') {
			const statuses = this.statuses.get(`${repo}@${rest[1]}`) ?? [];
			const { items, headers } = this.page(statuses, url);
			return Response.json({ state: aggregateStatus(statuses, this.statusAggregate), total_count: statuses.length, statuses: items }, { headers });
		}
		return Response.json({ message: 'Not Found' }, { status: 404 });
	}

	/** Страница массива по per_page/page; при наличии следующей — заголовок Link, как в GitHub. */
	private page<T>(items: T[], url: URL): { items: T[]; headers: Record<string, string> } {
		const perPage = this.pageCap ?? Number(url.searchParams.get('per_page') ?? '30');
		const number = Number(url.searchParams.get('page') ?? '1');
		const slice = items.slice((number - 1) * perPage, number * perPage);
		if (number * perPage >= items.length) return { items: slice, headers: {} };
		const next = new URL(url);
		next.searchParams.set('page', String(number + 1));
		return { items: slice, headers: { Link: `<${next.toString()}>; rel="next"` } };
	}

	private listPulls(repo: string, url: URL): Response {
		const page = Number(url.searchParams.get('page') ?? '1');
		if (this.failingListPage === page) return outage('503');
		const matching = (this.pulls.get(repo) ?? []).filter((pull) => pull.state === 'open' && pull.baseRef === url.searchParams.get('base'));
		const slice = matching.slice((page - 1) * this.listPageSize, page * this.listPageSize);
		const headers: Record<string, string> = {};
		if (page * this.listPageSize < matching.length) {
			const next = new URL(url);
			next.searchParams.set('page', String(page + 1));
			headers.Link = `<${next.toString()}>; rel="next"`;
		}
		return Response.json(slice.map((pull) => pullListItemJson(repo, pull)), { headers });
	}

	private merge(repo: string, number: number, raw: unknown): Response {
		const body = typeof raw === 'object' && raw !== null ? (raw as { merge_method?: string; sha?: string }) : null;
		const mode = this.mergeQueue.shift() ?? this.mergeMode;
		const pull = this.findPull(repo, number);
		if (mode === 'network') throw new Error('network error: simulated');
		if (!pull) return Response.json({ message: 'Not Found' }, { status: 404 });
		if (mode === 'sha_mismatch' || body?.sha !== pull.headSha) return Response.json({ message: 'Head branch was modified' }, { status: 409 });
		if (mode === 'reject') return Response.json({ message: 'Pull Request is not mergeable' }, { status: 405 });
		pull.merged = true;
		pull.state = 'closed';
		if (mode === 'network_after_merge') throw new Error('timeout: simulated');
		return Response.json({ merged: true, sha: mergeSha(number) });
	}

	private jira(url: URL): Response {
		if (this.jiraOutage) return outage(this.jiraOutage);
		const parts = url.pathname.split('/').filter(Boolean);
		const key = parts[4];
		const other = this.otherIssues.get(key);
		if (key !== this.issue.key && !other) return Response.json({ message: 'Issue Does Not Exist' }, { status: 404 });
		const current = other ? { ...this.issue, id: other.id, key, statusId: other.statusId } : this.issue;
		if (parts[5] === 'changelog') {
			const startAt = Number(url.searchParams.get('startAt') ?? '0');
			const maxResults = Number(url.searchParams.get('maxResults') ?? '100');
			const values = this.history.slice(startAt, startAt + Math.min(maxResults, this.historyPageLimit));
			return Response.json({
				self: url.toString(),
				startAt,
				maxResults,
				total: this.history.length,
				isLast: startAt + values.length >= this.history.length,
				values: values.map((entry) => ({
					id: entry.id,
					created: jiraTime(entry.created),
					items: entry.items.map((item) => ({ field: item.field, fieldId: item.fieldId, from: item.from, to: item.to })),
				})),
			});
		}
		return Response.json({ id: current.id, key: current.key, fields: { project: { key: current.projectKey }, status: { id: current.statusId, name: current.statusName } } });
	}

	private telegram(url: URL, body: { text?: string; message_id?: number; chat_id?: number; reply_markup?: unknown } | null): Response {
		const method = url.pathname.split('/').at(-1)!;
		if (this.telegramOutage === 'network') throw new Error('network error: simulated');
		if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
		if (method === 'sendMessage') {
			const message = { message_id: this.nextMessageId++, chat: { id: Number(body?.chat_id) }, text: body?.text ?? '', reply_markup: body?.reply_markup as never };
			this.messages.push(message);
			return Response.json({ ok: true, result: message });
		}
		if (method === 'editMessageText') {
			if (this.telegramOutage === 'not_modified') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }, { status: 400 });
			if (this.telegramOutage === '400') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, { status: 400 });
			const message = this.messages.find((candidate) => candidate.message_id === body?.message_id);
			if (!message) return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, { status: 400 });
			message.text = body?.text ?? '';
			message.reply_markup = body?.reply_markup as never;
			return Response.json({ ok: true, result: message });
		}
		return Response.json({ ok: false, error_code: 404, description: 'Not Found' }, { status: 404 });
	}

	// Удобные срезы журнала обращений.
	mergeCalls(): Call[] {
		return this.calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/merge'));
	}

	/** Обращения, в pathname которых есть фрагмент. Имени сервера в pathname нет — для этого есть `callsToHost`. */
	callsTo(fragment: string): Call[] {
		return this.calls.filter((call) => call.path.includes(fragment));
	}

	callsToHost(hostname: string): Call[] {
		return this.calls.filter((call) => new URL(call.url).hostname === hostname);
	}

	/** Обращения к списку PR репозиториев. */
	listCalls(): Call[] {
		return this.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/pulls'));
	}

	workflowDispatches(): Call[] {
		return this.calls.filter((call) => call.path.includes('/actions/workflows'));
	}

	cardTexts(): string[] {
		return this.messages.map((message) => message.text);
	}
}

/** Готовая группа из двух PR: CI успешен, GitHub разрешает слияние. */
export function readyTwoPulls(world: World): void {
	world.addPull(SOTBISRV, { number: 12, headRef: 'feature/BH-1942' }, SHA_SRV);
	world.addPull(TIMETABLE, { number: 7, headRef: 'fix/BH-1942' }, SHA_TT);
	world.passCi(SOTBISRV, SHA_SRV);
	world.passCi(TIMETABLE, SHA_TT);
}
