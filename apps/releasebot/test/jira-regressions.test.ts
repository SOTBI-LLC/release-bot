import { afterEach, it, vi, expect } from 'vitest';
import { resolveTransition } from '../src/jira/transition';
import { setup, reachWaiting, type Harness } from './jira-harness';
import { readyTwoPulls, SOTBISRV, TIMETABLE, MINUTE, REPOSITORIES, SHA_SRV, gitSha } from './jira-world';

afterEach(() => vi.restoreAllMocks());

it('keeps the SHA already seen on page one if page two of that same repo fails', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	for (let i = 0; i < 100; i++) h.world.addPull(SOTBISRV, { number: 100 + i, headRef: 'BH-' + (900 + i) });
	h.world.failingListPage = 2;
	await reachWaiting(h);
	expect(h.world.mergeCalls()).toHaveLength(0);
	expect(h.world.listCalls().some((c) => c.url.includes('page=2'))).toBe(true);
	h.world.failingListPage = null;
	const changed = gitSha('changed');
	h.world.findPull(SOTBISRV, 12)!.headSha = changed;
	h.world.passCi(SOTBISRV, changed);
	h.advance(2 * MINUTE);
	await h.alarm();
	expect({
		puts: h.world.mergeCalls().length,
		sentNewSha: h.world.mergeCalls().some((c) => JSON.stringify(c.body).includes(changed)),
	}).toEqual({ puts: 0, sentNewSha: false });
});

it('checks CI again after a 503 during the final PR list before the first merge', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	let reads = 0;
	h.world.onRequest = (c) => {
		if (c.path.endsWith('/sotbisrv/pulls') && ++reads === 2) h.world.githubOutage = '503';
	};
	await reachWaiting(h);
	expect((await h.status()).attempt?.stage).toBe('pre_merge');
	expect(h.world.mergeCalls()).toHaveLength(0);
	h.world.onRequest = null;
	h.world.githubOutage = null;
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
	const before = h.world.callsTo('/check-runs').length;
	h.advance(2 * MINUTE);
	await h.alarm();
	expect({ puts: h.world.mergeCalls().length, freshChecks: h.world.callsTo('/check-runs').length > before }).toEqual({
		puts: 0,
		freshChecks: true,
	});
});

it('accepts a distinct confirmed Jira re-entry seven seconds after the previous transition', async () => {
	const h = setup();
	await reachWaiting(h);
	const e = h.event();
	expect((await h.status()).attempt?.transitionId).toBe(e.changelogId);
	h.world.history.push(
		{ id: '58958', created: e.transitionedAt + 2000, items: [{ field: 'status', fieldId: 'status', from: '10500', to: '10100' }] },
		{ id: '58959', created: e.transitionedAt + 7000, items: [{ field: 'status', fieldId: 'status', from: '10100', to: '10500' }] },
	);
	const next = { ...e, transitionedAt: e.transitionedAt + 7000, changelogId: '58959' };
	expect(resolveTransition(h.world.issue, h.world.history, next)).toMatchObject({ ok: true, transitionId: '58959' });
	const result = await h.coordinator.accept(next);
	expect(result).toMatchObject({ accepted: true, generation: 2 });
});

it('rejects Retry after the issue left before the initial transition could be confirmed', async () => {
	const h = setup();
	h.world.issue.statusId = '3';
	h.world.history.push({
		id: '58958',
		created: h.event().transitionedAt + 30_000,
		items: [{ field: 'status', fieldId: 'status', from: '10500', to: '3' }],
	});
	await reachWaiting(h);
	expect((await h.status()).attempt).toMatchObject({ reason: 'not_confirmed', transitionId: null });
	const result = await h.coordinator.retry({ generation: 1, messageId: h.messageId() });
	expect([result.applied, (await h.status()).generation, h.world.messages.length]).toEqual([false, 1, 1]);
});

function addHistory(h: Harness, entries: number) {
	const entered = h.event().transitionedAt;
	for (let i = 0; i < entries; ++i)
		h.world.history.push({
			id: String(60000 + i),
			created: entered + i + 1,
			items: [{ field: 'description', fieldId: 'description', from: null, to: null }],
		});
}
it('makes forward progress on a ready group with 7 PRs and 20 history pages', async () => {
	const h = setup();
	for (const [i, repo] of REPOSITORIES.entries()) {
		const sha = gitSha('s' + i);
		h.world.addPull(repo, { number: i + 1, headRef: 'BH-1942' }, sha);
		h.world.passCi(repo, sha);
	}
	addHistory(h, 1900);
	await h.coordinator.accept(h.event());
	const trace = [];
	for (let i = 0; i < 7; i++) {
		const before = h.world.calls.length;
		h.advance(1000);
		await h.alarm();
		const a = (await h.status()).attempt;
		trace.push([a?.stage, a?.cursor, h.world.calls.length - before].join('/'));
		if (a?.phase === 'succeeded') break;
	}
	h.advance(60 * MINUTE);
	await h.alarm();
	expect((await h.status()).attempt?.phase, trace.join(', ')).toBe('succeeded');
});

it('bounds the total number of external requests in an alarm reading many history pages', async () => {
	const h = setup();
	addHistory(h, 4900);
	await h.coordinator.accept(h.event());
	const before = h.world.calls.length;
	await h.alarm();
	expect(h.world.calls.length - before).toBeLessThanOrEqual(50);
});

it('holds the first PUT if an awaited Telegram edit crosses the one-hour deadline', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'in_progress']]);
	await reachWaiting(h);
	const deadline = (await h.status()).attempt!.deadline;
	h.world.passCi(SOTBISRV, SHA_SRV);
	h.advance(60 * MINUTE - 400);
	const afterDeadline: number[] = [];
	let delayed = false;
	h.world.onRequest = (c) => {
		if (c.path.endsWith('/editMessageText') && JSON.stringify(c.body).includes('🔀 Слияние')) {
			delayed = true;
			h.advance(900);
		}
		if (c.method === 'PUT' && c.path.endsWith('/merge')) afterDeadline.push(Date.now() - deadline);
	};
	await h.alarm();
	expect(delayed).toBe(true);
	expect(afterDeadline[0]).toBe(-400);
});

it('keeps a single attempt and Telegram card for two id-less deliveries at opposite ends of the clock tolerance', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'in_progress']]);
	const e = { ...h.event(), changelogId: undefined };
	await h.coordinator.accept({ ...e, transitionedAt: e.transitionedAt - 9000 });
	await h.alarm();
	expect((await h.status()).attempt?.transitionId).toBe('58957');
	await h.coordinator.accept({ ...e, transitionedAt: e.transitionedAt + 9000 });
	await h.alarm();
	expect([(await h.status()).generation, h.world.messages.length]).toEqual([1, 1]);
});

it('requires the saved issue key if the Jira lookup now returns a different key for the same ID', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'in_progress']]);
	await reachWaiting(h);
	h.world.passCi(SOTBISRV, SHA_SRV);
	let changed = 0;
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		const res = await h.world.handle(input, init);
		if (!new URL(String(input)).pathname.endsWith('/issue/BH-1942')) return res;
		changed++;
		return Response.json({ ...((await res.json()) as object), key: 'BH-2042' });
	});
	h.advance(2 * MINUTE);
	await h.alarm();
	expect(changed).toBeGreaterThan(0);
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('counts all due generations against one alarm budget', async () => {
	const h = setup();
	addHistory(h, 400);
	const e = h.event();
	for (let i = 0; i < 8; ++i) {
		const r = await h.coordinator.accept({ ...e, changelogId: String(56000 + i), transitionedAt: e.transitionedAt - (10 - i) * 30000 });
		expect(r.accepted).toBe(true);
	}
	const before = h.world.calls.length;
	await h.alarm();
	expect(h.world.calls.length - before).toBeLessThanOrEqual(50);
});

it('an unchanged two-page list recovers after a 503 on its second page', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	for (let i = 0; i < 100; i++) h.world.addPull(SOTBISRV, { number: 100 + i, headRef: 'BH-' + (900 + i) });
	h.world.failingListPage = 2;
	await reachWaiting(h);
	expect(h.world.mergeCalls()).toHaveLength(0);
	h.world.failingListPage = null;
	h.advance(2 * MINUTE);
	await h.alarm();
	expect(h.world.mergeCalls()).toHaveLength(2);
});

it('failed CI without a 503 prevents both merges when GitHub reports clean PRs', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
	await reachWaiting(h);
	expect((await h.status()).attempt?.reason).toBe('ci_failed');
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('fresh CI after a normal two minute wait prevents a merge on a failing rerun', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	const second = h.world.findPull(TIMETABLE, 7)!;
	h.world.setChecks(TIMETABLE, second.headSha, [['CI / build', 'in_progress']]);
	await reachWaiting(h);
	h.world.passCi(TIMETABLE, second.headSha);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
	h.advance(2 * MINUTE);
	await h.alarm();
	expect((await h.status()).attempt?.reason).toBe('ci_failed');
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('requires PR CI when the only successful check is an unrelated manual restart', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.setChecks(TIMETABLE, h.world.findPull(TIMETABLE, 7)!.headSha, [['restart', 'completed', 'success']]);
	await reachWaiting(h);
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('resumes a long Jira history on a fresh alarm and refuses a later exit and return', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	addHistory(h, 4900);
	await reachWaiting(h);
	expect(h.world.mergeCalls()).toHaveLength(0);
	const t = h.event().transitionedAt;
	h.world.history.push(
		{ id: '67001', created: t + 6000, items: [{ field: 'status', from: '10500', to: '10100' }] },
		{ id: '67002', created: t + 7000, items: [{ field: 'status', from: '10100', to: '10500' }] },
	);
	h.advance(1000);
	await h.alarm();
	expect((await h.status()).attempt?.reason).toBe('not_confirmed');
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('fails closed if Jira replaces the history entry at the saved offset', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	addHistory(h, 101);
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'in_progress']]);
	await reachWaiting(h);
	h.world.history.at(-1)!.id = '99099';
	h.world.passCi(SOTBISRV, SHA_SRV);
	h.advance(2 * MINUTE);
	await h.alarm();
	expect((await h.status()).attempt?.reason).toBe('jira_unavailable');
	expect(h.world.mergeCalls()).toHaveLength(0);
});

it('resumes across several alarms even when Jira returns one entry per page', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.historyPageLimit = 1;
	addHistory(h, 105);
	await h.coordinator.accept(h.event());
	for (let step = 0; step < 7; step++) {
		h.advance(1000);
		const before = h.world.calls.length;
		await h.alarm();
		expect(h.world.calls.length - before).toBeLessThanOrEqual(50);
		if ((await h.status()).attempt?.phase === 'succeeded') break;
	}
	expect(h.world.mergeCalls()).toHaveLength(2);
});

it('refreshes already checked pulls after a transient error halfway through CI evaluation', async () => {
	const h = setup();
	readyTwoPulls(h.world);
	h.world.onRequest = (c) => {
		if (c.path.includes('/timetable/commits/')) h.world.githubOutage = '503';
	};
	await reachWaiting(h);
	expect(h.world.mergeCalls()).toHaveLength(0);
	h.world.githubOutage = null;
	h.world.onRequest = null;
	h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
	h.advance(2 * MINUTE);
	await h.alarm();
	expect((await h.status()).attempt?.reason).toBe('ci_failed');
	expect(h.world.mergeCalls()).toHaveLength(0);
});
