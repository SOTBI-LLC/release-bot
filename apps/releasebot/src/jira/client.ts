// Чтение задачи и истории статусов Jira REST API с доступом только на чтение.
import { z } from 'zod';
import type { RequestHooks } from '../github/http';
import { requirePublicHttpUrl } from '../urlPolicy';
import { parseTimestamp } from './event';
import type { JiraHistoryEntry, JiraIssueSnapshot } from './transition';

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
/** Глубина истории ограничена числом записей, а не страниц: лимит страницы у Jira может быть меньше запрошенного. */
const MAX_HISTORY_ENTRIES = 5000;

type JiraEnv = { JIRA_BASE_URL: string; JIRA_API_TOKEN: string; JIRA_USER_EMAIL?: string };

export class JiraApiError extends Error {
	readonly transient: boolean;
	readonly retryAfterMs: number | null;

	constructor(code: string, transient: boolean, retryAfterMs: number | null = null) {
		super(code);
		this.transient = transient;
		this.retryAfterMs = retryAfterMs;
	}
}

export function isJiraApiError(error: unknown): error is JiraApiError {
	return error instanceof JiraApiError;
}

export function jiraFailure(error: unknown): JiraApiError {
	return isJiraApiError(error) ? error : new JiraApiError('jira_unknown', false);
}

// Basic (email + API token) либо Bearer (PAT) — зависит от того, задан ли email пользователя.
function authorization(env: JiraEnv): string {
	const token = env.JIRA_API_TOKEN;
	if (!token) throw new JiraApiError('jira_not_configured', false);
	const user = env.JIRA_USER_EMAIL?.trim();
	if (user) return `Basic ${btoa(`${user}:${token}`)}`;
	return `Bearer ${token}`;
}

async function requestJson(env: JiraEnv, path: string, hooks: RequestHooks = {}): Promise<unknown> {
	if (!env.JIRA_BASE_URL) throw new JiraApiError('jira_not_configured', false);
	// Адрес Jira приходит из конфигурации, но проверяется перед каждым запросом, а не доверяется слепо.
	let base: string;
	try {
		base = requirePublicHttpUrl(env.JIRA_BASE_URL).toString().replace(/\/+$/, '');
	} catch {
		throw new JiraApiError('jira_url_not_allowed', false);
	}
	const headers = { Accept: 'application/json', Authorization: authorization(env) };
	let response: Response;
	hooks.onRequest?.();
	try {
		response = await fetch(`${base}/rest/api/3${path}`, {
			headers,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		if (error instanceof JiraApiError) throw error;
		throw new JiraApiError('jira_network', true);
	}
	if (!response.ok) {
		await response.body?.cancel();
		const retryAfter = response.headers.get('Retry-After');
		const retryable = response.status === 429 || response.status >= 500;
		const retryAfterMs = retryable && retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : null;
		throw new JiraApiError(`jira_${response.status}`, retryable, retryAfterMs);
	}
	try {
		return await response.json();
	} catch {
		throw new JiraApiError('jira_invalid_response', true);
	}
}

function parseTimestampField(value: string, id: string): number {
	const parsed = parseTimestamp(value);
	if (parsed === null) throw new JiraApiError('jira_invalid_timestamp', false, null);
	return parsed;
}

const IssueSchema = z.object({
	id: z.string(),
	key: z.string(),
	fields: z.object({
		project: z.object({ key: z.string() }),
		status: z.object({ id: z.string(), name: z.string() }),
	}),
});

const ChangelogPageSchema = z.object({
	isLast: z.boolean(),
	startAt: z.number(),
	values: z.array(
		z.object({
			id: z.string(),
			created: z.string(),
			items: z.array(z.object({ field: z.string(), fieldId: z.string().optional(), from: z.string().nullish(), to: z.string().nullish() })),
		}),
	),
});

/** Актуальные ID, ключ, проект и статус задачи. */
export async function fetchIssueSnapshot(env: JiraEnv, issueKey: string, hooks: RequestHooks = {}): Promise<JiraIssueSnapshot> {
	const parsed = IssueSchema.safeParse(await requestJson(env, `/issue/${encodeURIComponent(issueKey)}?fields=status,project`, hooks));
	if (!parsed.success) throw new JiraApiError('jira_schema', false);
	const { id, key, fields } = parsed.data;
	return { id, key, projectKey: fields.project.key, statusId: fields.status.id, statusName: fields.status.name };
}

/** Сохранённый префикс истории содержит только смены статуса. Последнюю запись перечитываем
 * для проверки непрерывности и получения всех новых переходов, включая выход и возврат. */
export interface HistoryCursor {
	offset: number;
	anchor: string;
	statuses: JiraHistoryEntry[];
}

export interface HistoryProgress {
	cursor?: HistoryCursor;
	save: (cursor: HistoryCursor) => void;
}

/**
 * Полная история изменений задачи по страницам, от ранних записей к поздним. Смещение следующей
 * страницы считается по фактически возвращённым записям: Jira вправе отдать меньше `maxResults`,
 * и шаг по запрошенному размеру пропускал бы записи. Страница без прогресса — не конец истории:
 * неполная история может подтвердить уже отменённый переход.
 */
export async function fetchIssueHistory(env: JiraEnv, issueKey: string, hooks: RequestHooks = {}, progress?: HistoryProgress): Promise<JiraHistoryEntry[]> {
	const history = [...(progress?.cursor?.statuses ?? [])];
	let startAt = progress?.cursor?.offset ?? 0;
	let anchor = progress?.cursor?.anchor;
	let pages = 0;
	for (;;) {
		const parsed = ChangelogPageSchema.safeParse(await requestJson(env, `/issue/${encodeURIComponent(issueKey)}/changelog?startAt=${startAt}&maxResults=${PAGE_SIZE}`, hooks));
		if (!parsed.success) throw new JiraApiError('jira_schema', false);
		const data = parsed.data;
		if (data.startAt !== startAt || (anchor && data.values[0]?.id !== anchor)) throw new JiraApiError('jira_history_changed', false);
		anchor = undefined;
		pages++;
		const next = startAt + data.values.length;
		if (next > MAX_HISTORY_ENTRIES || (!data.isLast && next === MAX_HISTORY_ENTRIES)) throw new JiraApiError('jira_history_too_large', false);
		for (const [index, value] of data.values.entries()) {
			const items = progress ? value.items.filter((item) => item.field === 'status' || item.fieldId === 'status') : value.items;
			if (progress && index === data.values.length - 1 && (pages % 10 === 0 || (data.isLast && pages > 1))) {
				progress.save({ offset: next - 1, anchor: value.id, statuses: [...history] });
			}
			if (!progress || items.length) history.push({ id: value.id, created: parseTimestampField(value.created, value.id), items });
		}
		if (data.isLast) return history;
		if (next <= startAt) throw new JiraApiError('jira_history_stalled', false);
		startAt = next;
	}
}
