import { runDurableObjectAlarm } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getJiraMergeCoordinator } from '../src/storage/client';
import { transitionEvent } from './jira-history';
import { CHECK_INTERVAL_MS } from '../src/jira/schedule';
import { NOW, SHA_TT, SOTBISRV, TIMETABLE, World, nextIssueId, readyTwoPulls } from './jira-world';

const webhook = (secret: string | null, body: unknown) =>
	exports.default.fetch('https://example.com/jira/webhook', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(secret === null ? {} : { 'X-Jira-Webhook-Secret': secret }) },
		body: JSON.stringify(body),
	});

function setup() {
	const issueId = nextIssueId();
	const world = new World().useFirstEntryHistory();
	world.issue.id = issueId;
	const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
	vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
	const coordinator = getJiraMergeCoordinator(env, issueId);
	return { world, issueId, coordinator, event: () => transitionEvent({ issueId }), status: () => coordinator.status(), advance: (ms: number) => clock.mockReturnValue(Date.now() + ms) };
}

afterEach(() => vi.restoreAllMocks());

describe('POST /jira/webhook', () => {
	it('rejects a missing or wrong secret before reading the body or touching storage', async () => {
		const h = setup();
		expect((await webhook(null, h.event())).status).toBe(401);
		expect((await webhook('wrong-secret', h.event())).status).toBe(401);
		expect((await h.status()).generation).toBe(0);
		expect(h.world.calls).toHaveLength(0);
	});

	it('rejects a malformed body after authentication', async () => {
		const h = setup();
		const response = await webhook('test-jira-secret', { ...h.event(), issueKey: 'not-a-key' });
		expect(response.status).toBe(400);
		expect((await h.status()).generation).toBe(0);
		expect(h.world.calls).toHaveLength(0);
	});

	it.each([
		['other_project', { projectKey: 'OTHER', issueKey: 'OTHER-1' }],
		['other_status', { fromStatusId: '3', toStatusId: '10100' }],
		['same_status', { fromStatusId: '10500' }],
	])('answers 202 with %s and starts nothing', async (reason, patch) => {
		const h = setup();
		const response = await webhook('test-jira-secret', { ...h.event(), ...patch });
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ accepted: false, reason });
		expect((await h.status()).generation).toBe(0);
		expect(h.world.calls).toHaveLength(0);
	});

	it('accepts one transition, saves it before answering and ignores a duplicate', async () => {
		const h = setup();
		const response = await webhook('test-jira-secret', h.event());
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual({ accepted: true, reason: 'accepted', generation: 1 });
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'verifying' });
		expect(h.world.cardTexts()).toHaveLength(1);
		const duplicate = await webhook('test-jira-secret', h.event());
		expect(duplicate.status).toBe(202);
		expect(await duplicate.json()).toEqual({ accepted: false, reason: 'duplicate', generation: 1 });
		expect((await h.status()).generation).toBe(1);
		expect(h.world.cardTexts()).toHaveLength(1);
	});

	it('answers 503 when the coordinator storage is unavailable', async () => {
		const h = setup();
		vi.spyOn(env.JIRA_MERGE_COORDINATOR, 'getByName').mockReturnValue({ accept: async () => { throw new Error('storage down'); } } as never);
		const response = await webhook('test-jira-secret', h.event());
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ accepted: false, reason: 'storage_unavailable' });
		expect(h.world.calls).toHaveLength(0);
	});

	it('accepts the body exactly as the documented Jira rule sends it and finds the transition by history', async () => {
		const h = setup();
		// Smart values подставлены: ID статусов из changelog, время — формат jiraDateTime, ID записи истории правило не передаёт.
		const event = h.event();
		const ruleBody = {
			issueId: event.issueId,
			issueKey: event.issueKey,
			projectKey: event.projectKey,
			fromStatusId: '10100',
			toStatusId: '10500',
			transitionedAt: '2026-12-08T16:27:18.571+0300',
		};
		expect(await webhook('test-jira-secret', ruleBody).then((response) => response.json())).toEqual({ accepted: true, reason: 'accepted', generation: 1 });
		await runDurableObjectAlarm(h.coordinator);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'no_pulls', transitionId: '58957', changelogId: null });
	});
});

describe('end to end through the webhook', () => {
	it('merges two pulls of one issue after waiting for CI with a single card and no workflow dispatch', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
		expect((await webhook('test-jira-secret', h.event())).status).toBe(202);
		await runDurableObjectAlarm(h.coordinator);
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', nextCheckAt: NOW + CHECK_INTERVAL_MS });
		expect(h.world.cardTexts()[0]).toContain('timetable#7 (fix/BH-1942) — ⏳ ожидает');
		h.advance(CHECK_INTERVAL_MS);
		h.world.passCi(TIMETABLE, SHA_TT);
		await runDurableObjectAlarm(h.coordinator);
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(h.world.mergeCalls().map((call) => call.path)).toEqual([`/repos/${SOTBISRV}/pulls/12/merge`, `/repos/${TIMETABLE}/pulls/7/merge`]);
		expect(h.world.callsTo('sendMessage')).toHaveLength(1);
		expect(h.world.cardTexts()[0]).toContain('✅ Все PR слиты (squash)');
		expect(h.world.workflowDispatches()).toHaveLength(0);
		expect(h.world.callsTo('/actions/')).toHaveLength(0);
	});

	it('keeps build notifications working next to the Jira route', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const response = await exports.default.fetch('https://example.com/build-notifications', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Releasebot-Secret': 'test-build-secret' },
			body: JSON.stringify({ repository: 'SOTBI-LLC/sotbisrv', ref: 'refs/heads/main', branch: 'main', sha: 'abc123', tag: 'v1.0.0', actor: 'builder', commit_message: 'Build', run_url: 'https://example.com/build/1' }),
		});
		expect(response.status).toBe(202);
		expect(await response.json()).toMatchObject({ release_id: expect.stringMatching(/^[0-9a-f]{12}$/) });
		expect(world.callsTo('sendMessage')).toHaveLength(1);
		expect(world.cardTexts()[0]).not.toContain('попытка');
	});
});
