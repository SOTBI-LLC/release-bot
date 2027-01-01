import { afterEach, expect, it, vi } from 'vitest';
import { reachWaiting, setup } from './jira-harness';
import { SOTBISRV, TIMETABLE, gitSha } from './jira-world';

afterEach(() => vi.restoreAllMocks());

it('groups the four branch examples, including several PRs in one repo, and ignores all false matches', async () => {
	const h = setup();
	const refs = ['BH-1942', 'fix/BH-1942', 'feature/BH-1942', 'feature/BH-1942-description'];
	for (const [i, headRef] of refs.entries()) {
		const sha = gitSha('candidate-' + i);
		h.world.addPull(SOTBISRV, { number: i + 1, headRef }, sha);
		h.world.passCi(SOTBISRV, sha);
	}
	for (const [i, headRef] of ['BH-19420', 'XBH-1942', 'feature/BH-1942-BH-1918', 'topic'].entries()) {
		h.world.addPull(TIMETABLE, { number: i + 11, headRef, title: 'BH-1942' });
	}
	h.world.addPull(TIMETABLE, { number: 21, headRef: 'BH-1942', baseRef: 'main' });
	h.world.addPull(TIMETABLE, { number: 22, headRef: 'BH-1942', state: 'closed' });
	await reachWaiting(h);
	for (let i = 0; i < 4 && (await h.status()).attempt?.phase !== 'succeeded'; i++) {
		h.advance(1000);
		await h.alarm();
	}
	expect((await h.status()).attempt?.phase).toBe('succeeded');
	expect(h.world.mergeCalls().map((c) => c.path)).toEqual(refs.map((_, i) => '/repos/' + SOTBISRV + '/pulls/' + (i + 1) + '/merge'));
	expect(h.world.mergeCalls().map((c) => c.body)).toEqual(refs.map((_, i) => ({ merge_method: 'squash', sha: gitSha('candidate-' + i) })));
	expect(h.world.workflowDispatches()).toHaveLength(0);
});

it('leaves a PR untouched when the issue key appears only in its title', async () => {
	const h = setup();
	const p = h.world.addPull(SOTBISRV, { number: 3, headRef: 'feature/other', title: 'BH-1942' });
	h.world.passCi(SOTBISRV, p.headSha);
	await reachWaiting(h);
	expect((await h.status()).attempt?.reason).toBe('no_pulls');
	expect(h.world.mergeCalls()).toHaveLength(0);
});
