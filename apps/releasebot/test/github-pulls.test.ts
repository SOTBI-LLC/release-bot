import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '../src/github/http';
import { getCombinedStatus, getPullRequest, getRepositoryMergeSettings, listCheckRuns, listOpenPullRequestsToMaster, mergePullRequestSquash } from '../src/github/pulls';
import { SOTBISRV, World } from './jira-world';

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
		world.addPull(SOTBISRV, { number: 12, headRef: 'feature/BH-1942' }, 'sha-12');
		world.addPull(SOTBISRV, { number: 13, headRef: 'BH-1942-hotfix' }, 'sha-13');
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const pulls = await listOpenPullRequestsToMaster(env, token, SOTBISRV);
		expect(pulls.map((pull) => [pull.number, pull.headSha, pull.repo, pull.baseRef])).toEqual([[12, 'sha-12', SOTBISRV, 'master'], [13, 'sha-13', SOTBISRV, 'master']]);
		expect(world.calls.map((call) => call.path + new URL(call.url).search)).toEqual([
			`/repos/${SOTBISRV}/pulls?state=open&base=master&sort=created&direction=desc&per_page=100&page=1`,
			`/repos/${SOTBISRV}/pulls?state=open&base=master&sort=created&direction=desc&per_page=100&page=2`,
		]);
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
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' });
		world.addPull(SOTBISRV, { number: 13, headRef: 'BH-1942' });
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => listOpenPullRequestsToMaster(env, token, SOTBISRV))).toEqual({ kind: 'transient', code: 'github_503', retryAfterMs: 120000 });
		expect(world.calls).toHaveLength(2);
	});
});

describe('pull reads', () => {
	it('reads a single pull, check runs, combined status and merge settings', async () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, 'sha-12');
		world.setChecks(SOTBISRV, 'sha-12', [['CI / build', 'completed', 'success']]);
		world.statuses.set(`${SOTBISRV}@sha-12`, [{ id: 5, context: 'lint', state: 'success', updated_at: '2026-12-30T06:00:00Z' }]);
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect((await getPullRequest(env, token, SOTBISRV, 12)).headSha).toBe('sha-12');
		expect(await listCheckRuns(env, token, SOTBISRV, 'sha-12')).toEqual([{ id: 1, name: 'CI / build', status: 'completed', conclusion: 'success' }]);
		expect(await getCombinedStatus(env, token, SOTBISRV, 'sha-12')).toEqual({ state: 'success', totalCount: 1, statuses: [{ id: 5, context: 'lint', state: 'success', updatedAt: Date.parse('2026-12-30T06:00:00Z') }] });
		expect(await getCombinedStatus(env, token, SOTBISRV, 'unknown')).toMatchObject({ state: 'pending', totalCount: 0 });
		expect(await getRepositoryMergeSettings(env, token, SOTBISRV)).toEqual({ fullName: SOTBISRV, defaultBranch: 'master', allowSquashMerge: true, archived: false });
		expect(world.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'releasebot/0.0.1' });
	});

	it('reports missing pulls and transient outages distinctly', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await failure(() => getPullRequest(env, token, SOTBISRV, 404))).toEqual({ kind: 'permanent', code: 'github_404', status: 404 });
		world.githubOutage = 'network';
		expect(await failure(() => getPullRequest(env, token, SOTBISRV, 1))).toEqual({ kind: 'transient', code: 'github_network', retryAfterMs: null });
	});
});

describe('squash merge request', () => {
	const setup = () => {
		const world = new World();
		world.addPull(SOTBISRV, { number: 12, headRef: 'BH-1942' }, 'sha-12');
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		return world;
	};

	it('sends exactly one squash request for the pinned head SHA of the master pull', async () => {
		const world = setup();
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'merged', mergeSha: 'sha-12-merge' });
		expect(world.mergeCalls()).toHaveLength(1);
		const call = world.mergeCalls()[0]!;
		expect(call.method).toBe('PUT');
		expect(call.url).toBe(`https://api.github.com/repos/${SOTBISRV}/pulls/12/merge`);
		expect(call.body).toEqual({ merge_method: 'squash', sha: 'sha-12' });
		expect(call.headers.Authorization).toBe(`Bearer ${token}`);
	});

	it('never falls back to another method or SHA', async () => {
		const world = setup();
		world.mergeMode = 'sha_mismatch';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'rejected', status: 409, code: 'github_409' });
		world.mergeMode = 'reject';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'rejected', status: 405, code: 'github_405' });
		expect(world.mergeCalls().every((call) => JSON.stringify(call.body) === '{"merge_method":"squash","sha":"sha-12"}')).toBe(true);
		expect(world.findPull(SOTBISRV, 12)?.merged).toBe(false);
	});

	it('treats a lost answer after sending as unknown, not as a rejection or success', async () => {
		const world = setup();
		world.mergeMode = 'network';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'unknown', code: 'github_network' });
		world.mergeMode = 'network_after_merge';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'unknown', code: 'github_network' });
		expect(world.findPull(SOTBISRV, 12)?.merged).toBe(true);
		world.mergeMode = 'ok';
		world.githubOutage = '503';
		expect(await mergePullRequestSquash(env, token, SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'unknown', code: 'github_503' });
	});

	it('makes no request without a token', async () => {
		const world = setup();
		expect(await mergePullRequestSquash(env, '', SOTBISRV, 12, 'sha-12')).toEqual({ kind: 'rejected', status: null, code: 'github_token_missing' });
		expect(await failure(() => listOpenPullRequestsToMaster(env, '', SOTBISRV))).toEqual({ kind: 'permanent', code: 'github_token_missing', status: null });
		expect(world.calls).toHaveLength(0);
	});
});
