// Чтение задачи и истории статусов Jira REST API с доступом только на чтение.
import { z } from 'zod';
import type { RequestHooks } from '../github/http';
import { requirePublicHttpUrl } from '../urlPolicy';
import { parseTimestamp } from './event';
import type { JiraHistoryEntry, JiraIssueSnapshot } from './transition';

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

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
	try {
		hooks.onRequest?.();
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

/** Полная история изменений задачи по страницам, от ранних записей к поздним. */
export async function fetchIssueHistory(env: JiraEnv, issueKey: string, hooks: RequestHooks = {}): Promise<JiraHistoryEntry[]> {
	const history: JiraHistoryEntry[] = [];
	for (let page = 0; page < MAX_PAGES; page++) {
		const parsed = ChangelogPageSchema.safeParse(
			await requestJson(env, `/issue/${encodeURIComponent(issueKey)}/changelog?startAt=${page * PAGE_SIZE}&maxResults=${PAGE_SIZE}`, hooks),
		);
		if (!parsed.success) throw new JiraApiError('jira_schema', false);
		const data = parsed.data;
		for (const value of data.values) {
			history.push({ id: value.id, created: parseTimestampField(value.created, value.id), items: value.items });
		}
		if (data.isLast || data.values.length === 0) return history;
	}
	throw new JiraApiError('jira_history_too_large', false);
}
