// Чтение PR, проверок и настроек репозитория, squash-слияние с проверкой head SHA.
// Используется только для автослияния по Jira и только с отдельным токеном.
import { z } from 'zod';
import type { CheckRun, CombinedStatus } from '../jira/readiness';
import { JIRA_BASE_BRANCH } from '../jira/config';
import { GithubApiError, githubRequest } from './http';
import type { GithubEnv, RequestHooks } from './http';

const PER_PAGE = 100;
const MAX_PAGES = 20;
const GIT_SHA = /^[0-9a-f]{40}$/;

const RepositorySchema = z.object({
	full_name: z.string(),
	default_branch: z.string(),
	allow_squash_merge: z.boolean(),
	archived: z.boolean(),
});

const GitRefSchema = z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() });

/**
 * Элемент списка PR («Pull Request Simple»). GitHub не включает сюда `merged`, `mergeable`
 * и `mergeable_state` — они появляются только в ответе на чтение отдельного PR.
 */
const PullListItemSchema = z.object({
	number: z.number().int().positive(),
	title: z.string(),
	state: z.string(),
	draft: z.boolean().default(false),
	head: z.object({ ref: z.string(), sha: z.string().regex(GIT_SHA), repo: z.object({ full_name: z.string() }).nullable() }),
	base: GitRefSchema,
});

/** Отдельный PR: вычисленные GitHub поля возможности слияния здесь обязательны. */
const PullDetailSchema = PullListItemSchema.extend({
	draft: z.boolean(),
	merged: z.boolean(),
	mergeable: z.boolean().nullable(),
	mergeable_state: z.string().nullable(),
});

const CheckRunsSchema = z.object({
	total_count: z.number(),
	check_runs: z.array(
		z.object({
			app: z.object({ slug: z.string().optional() }).nullable().optional(),
			pull_requests: z.array(z.object({ number: z.number() })).optional(),
			id: z.number(),
			name: z.string(),
			status: z.string(),
			conclusion: z.string().nullable(),
		}),
	),
});

const CombinedStatusPageSchema = z.object({
	state: z.string(),
	total_count: z.number(),
	statuses: z.array(z.object({ id: z.number(), context: z.string(), state: z.string(), updated_at: z.string() })),
});

const MergeSchema = z.object({ merged: z.boolean(), sha: z.string().nullable().optional() });

/** PR в объёме списка: достаточно для поиска группы и фиксации версии. */
export interface PullSummary {
	repo: string;
	number: number;
	title: string;
	state: string;
	draft: boolean;
	headRef: string;
	headSha: string;
	headRepo: string | null;
	baseRef: string;
}

/** PR из отдельного чтения с вычисленной GitHub возможностью слияния. */
export interface PullRequest extends PullSummary {
	merged: boolean;
	mergeable: boolean | null;
	mergeableState: string | null;
	baseRepo: string | null;
}

export interface RepositoryMergeSettings {
	fullName: string;
	defaultBranch: string;
	allowSquashMerge: boolean;
	archived: boolean;
}

export type MergeOutcome = { kind: 'merged'; mergeSha: string } | { kind: 'rejected'; status: number | null; code: string } | { kind: 'unknown'; code: string };

function parse<T>(schema: z.ZodType<T>, json: unknown): T {
	const parsed = schema.safeParse(json);
	if (!parsed.success) throw new GithubApiError({ kind: 'permanent', code: 'github_schema', status: null });
	return parsed.data;
}

/** SHA попадает в путь запроса, поэтому допускается только полный hex-объект Git. */
function assertSha(sha: string): string {
	if (!GIT_SHA.test(sha)) throw new GithubApiError({ kind: 'permanent', code: 'github_invalid_sha', status: null });
	return sha;
}

function hasNextPage(response: Response): boolean {
	const link = response.headers.get('Link');
	return link !== null && /<[^>]+>;\s*rel="next"/.test(link);
}

function toSummary(json: z.infer<typeof PullListItemSchema>, requestedRepo: string): PullSummary {
	return {
		repo: json.base.repo?.full_name ?? requestedRepo,
		number: json.number,
		title: json.title,
		state: json.state,
		draft: json.draft,
		headRef: json.head.ref,
		headSha: json.head.sha,
		headRepo: json.head.repo?.full_name ?? null,
		baseRef: json.base.ref,
	};
}

function toPull(json: z.infer<typeof PullDetailSchema>, requestedRepo: string): PullRequest {
	return {
		...toSummary(json, requestedRepo),
		merged: json.merged,
		mergeable: json.mergeable,
		mergeableState: json.mergeable_state,
		baseRepo: json.base.repo?.full_name ?? null,
	};
}

async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw new GithubApiError({ kind: 'transient', code: 'github_invalid_response', retryAfterMs: null });
	}
}

/** Все страницы списка; неполученная страница — ошибка, а не пустой результат. */
async function readAllPages<T>(env: GithubEnv, token: string, path: string, page: (json: unknown) => T[], hooks: RequestHooks): Promise<T[]> {
	const items: T[] = [];
	for (let number = 1; ; number++) {
		const response = await githubRequest(env, token, `${path}${path.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${number}`, {}, hooks);
		items.push(...page(await readJson(response)));
		if (!hasNextPage(response)) return items;
		if (number >= MAX_PAGES) throw new GithubApiError({ kind: 'permanent', code: 'github_page_limit', status: null });
	}
}

/** Открытые PR с базой `master` одного репозитория в объёме списка, все страницы. */
export async function listOpenPullRequestsToMaster(
	env: GithubEnv,
	token: string,
	repo: string,
	hooks: RequestHooks = {},
	observe?: (page: PullSummary[]) => void,
): Promise<PullSummary[]> {
	const path = `/repos/${repo}/pulls?state=open&base=${JIRA_BASE_BRANCH}&sort=created&direction=desc`;
	return readAllPages(
		env,
		token,
		path,
		(json) => {
			const page = parse(z.array(PullListItemSchema), json).map((item) => toSummary(item, repo));
			observe?.(page);
			return page;
		},
		hooks,
	);
}

export async function getPullRequest(env: GithubEnv, token: string, repo: string, pullNumber: number, hooks: RequestHooks = {}): Promise<PullRequest> {
	const response = await githubRequest(env, token, `/repos/${repo}/pulls/${pullNumber}`, {}, hooks);
	return toPull(parse(PullDetailSchema, await readJson(response)), repo);
}

export async function listCheckRuns(env: GithubEnv, token: string, repo: string, sha: string, hooks: RequestHooks = {}): Promise<CheckRun[]> {
	const pages = await readAllPages(env, token, `/repos/${repo}/commits/${assertSha(sha)}/check-runs`, (json) => parse(CheckRunsSchema, json).check_runs, hooks);
	return pages;
}

/** Сводный статус коммита по всем страницам: `state` и `total_count` агрегируют все контексты. */
export async function getCombinedStatus(env: GithubEnv, token: string, repo: string, sha: string, hooks: RequestHooks = {}): Promise<CombinedStatus> {
	const pages = await readAllPages(env, token, `/repos/${repo}/commits/${assertSha(sha)}/status`, (json) => [parse(CombinedStatusPageSchema, json)], hooks);
	return {
		state: pages[0]!.state,
		totalCount: pages[0]!.total_count,
		statuses: pages.flatMap((page) => page.statuses).map((status) => ({ id: status.id, context: status.context, state: status.state, updatedAt: Date.parse(status.updated_at) })),
	};
}

export async function getRepositoryMergeSettings(env: GithubEnv, token: string, repo: string, hooks: RequestHooks = {}): Promise<RepositoryMergeSettings> {
	const response = await githubRequest(env, token, `/repos/${repo}`, {}, hooks);
	const json = parse(RepositorySchema, await readJson(response));
	return { fullName: json.full_name, defaultBranch: json.default_branch, allowSquashMerge: json.allow_squash_merge, archived: json.archived };
}

/**
 * Единственный разрешённый способ слияния: squash с проверкой зафиксированного head SHA.
 * Отложенное слияние на стороне GitHub не используется. Сетевой сбой или 5xx после отправки
 * не доказывают ни успех, ни отказ — такой результат требует сверки состояния PR.
 */
export async function mergePullRequestSquash(env: GithubEnv, token: string, repo: string, pullNumber: number, sha: string, hooks: RequestHooks = {}): Promise<MergeOutcome> {
	let response: Response;
	try {
		response = await githubRequest(
			env,
			token,
			`/repos/${repo}/pulls/${pullNumber}/merge`,
			{
				method: 'PUT',
				body: { merge_method: 'squash', sha },
			},
			hooks,
		);
	} catch (error) {
		if (error instanceof GithubApiError && error.failure.kind === 'permanent') {
			return { kind: 'rejected', status: error.failure.status, code: error.failure.code };
		}
		return { kind: 'unknown', code: error instanceof GithubApiError ? error.failure.code : 'github_unknown' };
	}
	const result = parse(MergeSchema, await readJson(response));
	if (!result.merged) return { kind: 'rejected', status: response.status, code: 'github_not_merged' };
	return { kind: 'merged', mergeSha: result.sha ?? '' };
}
