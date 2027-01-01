import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '../src/github/http';
import { getCombinedStatus, getPullRequest, getRepositoryMergeSettings, listCheckRuns, listOpenPullRequestsToMaster, mergePullRequestSquash } from '../src/github/pulls';
import { SHA_12, SHA_13, SOTBISRV, World, mergeSha } from './jira-world';

const token = 'test-merge-token';
const failure = async (run: () => Promise<unknown>) => {
	try {
		await run();
		return 'ok';
	} catch (error) {
		return error instanceof GithubApiError ? error.failure : String(error);
	}
};

afterEach(() => vi.restoreAllMocks());

describe('pull request listing', () => {
	it('follows Link pagination and stops after the last page', async () => {
		const world = new World();
		world.listPageSize = 1;
		world.addPull(SOTBISRV, { number: 12, headRef: 'feature/BH-1942' }, SHA_12);
		world.addPull(SOTBISRV, { number: 13, headRef: 'BH-1942-hotfix' }, SHA_13);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const pulls = await listOpenPullRequestsToMaster(env, token, SOTBISRV);
		expect(pulls.map((pull) => [pull.number, pull.headSha, pull.repo, pull.baseRef])).toEqual([
			[12, SHA_12, SOTBISRV, 'master'],
			[13, SHA_13, SOTBISRV, 'master'],
		]);
		expect(world.calls.map((call) => call.path + new URL(call.url).search)).toEqual([
			`/repos/${SOTBISRV}/pulls?state=open&base=master&sort=created&direction=desc&per_page=100&page=1`,
			`/repos/${SOTBISRV}/pulls?state=open&base=master&sort=created&direction=desc&per_page=100&page=2`,
		]);
	});

	it('parses the real list shape, which carries no merged, mergeable or mergeable_state', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'feature/BH-1942' }, SHA_12);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const [pull, ...rest] = await listOpenPullRequestsToMaster(env, token, SOTBISRV);
		expect(rest).toEqual([]);
		const response = await world.handle(`https://api.github.com/repos/${SOTBISRV}/pulls?state=open&base=master`);
		const [item] = (await response.json()) as Record<string, unknown>[];
		expect(Object.keys(item!).sort()).toEqual(['base', 'draft', 'head', 'number', 'state', 'title']);
		expect(pull).toMatchObject({ number: 12, headSha: SHA_12, headRepo: SOTBISRV, baseRef: 'master', draft: false, state: 'open' });
		expect('mergeable' in pull!).toBe(false);
	});

	it('lists drafts and fork pulls with their real origin and base', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 1, headRef: 'BH-1942-draft', draft: true });
		world.addPull(SOTBISRV, { number: 2, headRef: 'BH-1942', headRepo: 'contributor/sotbisrv' });
		world.addPull(SOTBISRV, { number: 3, headRef: 'BH-1942', baseRef: 'develop' });
		world.addPull(SOTBISRV, { number: 4, headRef: 'BH-1942', state: 'closed' });
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const pulls = await listOpenPullRequestsToMaster(env, token, SOTBISRV);
		expect(pulls.map((pull) => [pull.number, pull.draft, pull.headRepo, pull.baseRef])).toEqual([
			[1, true, SOTBISRV, 'master'],
			[2, false, 'contributor/sotbisrv', 'master'],
		]);
	});

	it('returns an empty list without extra requests', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await listOpenPullRequestsToMaster(env, token, SOTBISRV)).toEqual([]);
		expect(world.calls).toHaveLength(1);
	});

	it('fails the whole listing when a later page is unavailable', async () => {
		const world = new World();
		world.listPageSize = 1;
		world.failingListPage = 2;
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, SHA_12);
		world.addPull(SOTBISRV, { number: 13, headRef: 'BH-1942' }, SHA_13);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => listOpenPullRequestsToMaster(env, token, SOTBISRV))).toEqual({ kind: 'transient', code: 'github_503', retryAfterMs: 120000 });
		expect(world.calls).toHaveLength(2);
	});

	it('rejects a pull whose head SHA is not a Git object id before it reaches a URL path', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, '../../status?x=1');
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => listOpenPullRequestsToMaster(env, token, SOTBISRV))).toEqual({ kind: 'permanent', code: 'github_schema', status: null });
		expect(await failure(() => listCheckRuns(env, token, SOTBISRV, 'abc'))).toEqual({ kind: 'permanent', code: 'github_invalid_sha', status: null });
		expect(world.calls).toHaveLength(1);
	});
});

describe('pull reads', () => {
	it('reads a single pull, check runs, combined status and merge settings', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, SHA_12);
		world.setChecks(SOTBISRV, SHA_12, [['CI / build', 'completed', 'success']]);
		world.statuses.set(`${SOTBISRV}@${SHA_12}`, [{ id: 5, context: 'lint', state: 'success', updated_at: '2026-12-30T06:00:00Z' }]);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect((await getPullRequest(env, token, SOTBISRV, 12)).headSha).toBe(SHA_12);
		expect(await listCheckRuns(env, token, SOTBISRV, SHA_12)).toEqual([{ id: 1, name: 'CI / build', status: 'completed', conclusion: 'success' }]);
		expect(await getCombinedStatus(env, token, SOTBISRV, SHA_12)).toEqual({
			state: 'success',
			totalCount: 1,
			statuses: [{ id: 5, context: 'lint', state: 'success', updatedAt: Date.parse('2026-12-30T06:00:00Z') }],
		});
		expect(await getCombinedStatus(env, token, SOTBISRV, SHA_13)).toMatchObject({ state: 'pending', totalCount: 0, statuses: [] });
		expect(await getRepositoryMergeSettings(env, token, SOTBISRV)).toEqual({ fullName: SOTBISRV, defaultBranch: 'master', allowSquashMerge: true, archived: false });
		expect(world.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'releasebot/0.0.1' });
	});

	it('requires the mergeability fields in the single-pull response, unlike the list', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, SHA_12);
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const response = await world.handle(input, init);
			const { mergeable, mergeable_state, ...rest } = (await response.json()) as Record<string, unknown>;
			return Response.json(rest);
		});
		expect(await failure(() => getPullRequest(env, token, SOTBISRV, 12))).toEqual({ kind: 'permanent', code: 'github_schema', status: null });
	});

	it('reads every page of the combined status and keeps the aggregate state', async () => {
		const world = new World();
		world.pageCap = 30;
		const statuses = Array.from({ length: 31 }, (_, index) => ({ id: index + 1, context: `ctx-${index}`, state: index === 30 ? 'failure' : 'success', updated_at: '2026-12-30T06:00:00Z' }));
		world.statuses.set(`${SOTBISRV}@${SHA_12}`, statuses);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const combined = await getCombinedStatus(env, token, SOTBISRV, SHA_12);
		expect(combined.state).toBe('failure');
		expect(combined.totalCount).toBe(31);
		expect(combined.statuses).toHaveLength(31);
		expect(combined.statuses.at(-1)).toMatchObject({ context: 'ctx-30', state: 'failure' });
		expect(world.callsTo('/status').map((call) => new URL(call.url).searchParams.get('page'))).toEqual(['1', '2']);
	});

	it('reports missing pulls and transient outages distinctly', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => getPullRequest(env, token, SOTBISRV, 404))).toEqual({ kind: 'permanent', code: 'github_404', status: 404 });
		world.githubOutage = 'network';
		expect(await failure(() => getPullRequest(env, token, SOTBISRV, 1))).toEqual({ kind: 'transient', code: 'github_network', retryAfterMs: null });
	});

	it('treats a rate-limited 403 as transient with the Retry-After delay, and a plain 403 as a refusal', async () => {
		const world = new World();
		world.githubOutage = '403_rate_limit';
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => listOpenPullRequestsToMaster(env, token, SOTBISRV))).toEqual({ kind: 'transient', code: 'github_403', retryAfterMs: 200000 });
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ message: 'Resource not accessible' }, { status: 403 }));
		expect(await failure(() => listOpenPullRequestsToMaster(env, token, SOTBISRV))).toEqual({ kind: 'permanent', code: 'github_403', status: 403 });
	});

	it('refuses base URLs that are not public http(s) hosts before any request', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
		for (const base of ['http://127.0.0.1:8080', 'http://localhost:8080', 'https://10.0.0.5/api', 'https://github.internal', 'https://user:pass@api.github.com', 'ftp://api.github.com']) {
			expect(await failure(() => listOpenPullRequestsToMaster({ GITHUB_API_BASE_URL: base }, token, SOTBISRV))).toEqual({ kind: 'permanent', code: 'github_url_not_allowed', status: null });
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('squash merge request', () => {
	const setup = () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, SHA_12);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		return world;
	};

	it('sends exactly one squash request for the pinned head SHA of the master pull', async () => {
		const world = setup();
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'merged', mergeSha: mergeSha(12) });
		expect(world.mergeCalls()).toHaveLength(1);
		const call = world.mergeCalls()[0]!;
		expect(call.method).toBe('PUT');
		expect(call.url).toBe(`https://api.github.com/repos/${SOTBISRV}/pulls/12/merge`);
		expect(call.body).toEqual({ merge_method: 'squash', sha: SHA_12 });
		expect(call.headers.Authorization).toBe(`Bearer ${token}`);
	});

	it('never falls back to another method or SHA', async () => {
		const world = setup();
		world.mergeMode = 'sha_mismatch';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'rejected', status: 409, code: 'github_409' });
		world.mergeMode = 'reject';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'rejected', status: 405, code: 'github_405' });
		expect(world.mergeCalls().every((call) => JSON.stringify(call.body) === JSON.stringify({ merge_method: 'squash', sha: SHA_12 }))).toBe(true);
		expect(world.findPull(SOTBISRV, 12)?.merged).toBe(false);
	});

	it('treats a lost answer after sending as unknown, not as a rejection or success', async () => {
		const world = setup();
		world.mergeMode = 'network';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'unknown', code: 'github_network' });
		world.mergeMode = 'network_after_merge';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'unknown', code: 'github_network' });
		expect(world.findPull(SOTBISRV, 12)?.merged).toBe(true);
		world.mergeMode = 'ok';
		world.githubOutage = '503';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, SHA_12)).toEqual({ kind: 'unknown', code: 'github_503' });
	});

	it('makes no request without a token', async () => {
		const world = setup();
		expect(await mergePullRequestSquash(env, '', SOTBISRV, 12, SHA_12)).toEqual({ kind: 'rejected', status: null, code: 'github_token_missing' });
		expect(await failure(() => listOpenPullRequestsToMaster(env, '', SOTBISRV))).toEqual({ kind: 'permanent', code: 'github_token_missing', status: null });
		expect(world.calls).toHaveLength(0);
	});
});
