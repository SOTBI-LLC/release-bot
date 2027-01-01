import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JiraMergeCoordinator } from '../src/jira/coordinator';
import type { Env } from '../src/env';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS } from '../src/jira/schedule';
import { getJiraMergeCoordinator } from '../src/storage/client';
import { reachWaiting, reenterStatus, setup } from './jira-harness';
import type { Harness } from './jira-harness';
import { transitionEvent } from './jira-history';
import { EXCELGEN, MINUTE, NOW, ORG, REPOSITORIES, SOTBISRV, SHA_NEW, SHA_SRV, SHA_TT, SHA_TT_2, SHA_TT_9, TIMETABLE, gitSha, mergeSha, readyTwoPulls } from './jira-world';

afterEach(() => vi.restoreAllMocks());

/** Группа из двух PR, у timetable CI ещё выполняется. */
function twoPullsWithRunningCi(world: Harness['world']): void {
	readyTwoPulls(world);
	world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
}

/** Запускает alarm, пока есть что выполнять (шаг секунды — минимальный интервал планировщика); возвращает число запросов на каждый запуск. */
async function drain(h: Harness, limit = 12): Promise<number[]> {
	const perAlarm: number[] = [];
	for (let round = 0; round < limit; round++) {
		const before = h.world.calls.length;
		if (!(await h.alarm())) break;
		perAlarm.push(h.world.calls.length - before);
		h.advance(1_000);
	}
	return perAlarm;
}

describe('accepting transitions', () => {
	it('creates one attempt and one card per transition and refuses a redelivery', async () => {
		const h = setup();
		expect(await h.coordinator.accept(h.event())).toEqual({ accepted: true, reason: 'accepted', generation: 1 });
		const attempt = (await h.status()).attempt!;
		expect(attempt).toMatchObject({ generation: 1, phase: 'verifying', deadline: NOW + ATTEMPT_TTL_MS, nextCheckAt: NOW, cardStatus: 'sent', createdBy: 'webhook', stage: 'recheck', cursor: 0 });
		expect(h.world.cardTexts()).toHaveLength(1);
		expect(h.world.cardTexts()[0]).toContain('Проверяем переход в Jira');
		expect(h.world.cardTexts()[0]).toContain('🔧 BH-1942 · попытка №1');
		expect(h.world.callsTo('sendMessage')[0]!.url).toContain('/bot123456:test-token/sendMessage');
		expect(h.world.callsTo('sendMessage')[0]!.body).toMatchObject({ chat_id: '-1001853482448', link_preview_options: { is_disabled: true } });

		expect(await h.coordinator.accept(h.event())).toEqual({ accepted: false, reason: 'duplicate', generation: 1 });
		expect((await h.status()).generation).toBe(1);
		expect(h.world.cardTexts()).toHaveLength(1);
		expect(h.world.calls).toHaveLength(1);
	});

	it('lets concurrent deliveries create a single attempt', async () => {
		const h = setup();
		const results = await Promise.all([h.coordinator.accept(h.event()), h.coordinator.accept(h.event()), h.coordinator.accept(h.event())]);
		expect(results.map((result) => result.reason).sort()).toEqual(['accepted', 'duplicate', 'duplicate']);
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'verifying' });
		expect(h.world.cardTexts()).toHaveLength(1);
	});

	it('restores the attempt and its alarm in a reconstructed coordinator', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		await runInDurableObject(h.coordinator, async (_instance, state) => {
			const restored = new JiraMergeCoordinator(state, env);
			const status = await restored.status();
			expect(status.attempt).toMatchObject({ generation: 1, phase: 'waiting', transitionId: '58957', cardMessageId: h.messageId() });
			expect(status.pulls.map((pull) => pull.headSha)).toEqual([SHA_SRV, SHA_TT]);
			expect(await state.storage.getAlarm()).toBe(NOW + CHECK_INTERVAL_MS);
		});
	});

	it('treats a redelivery with a drifted timestamp as the same transition: one attempt, one card, Cancel stays valid', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		const event = h.event();
		const again = { ...event, transitionedAt: event.transitionedAt + 1_000, changelogId: undefined };
		expect(await h.coordinator.accept(again)).toEqual({ accepted: false, reason: 'duplicate', generation: 1 });
		expect((await h.status()).generation).toBe(1);
		expect(h.world.cardTexts()).toHaveLength(1);
		expect(await h.coordinator.cancel({ generation: 1, messageId: h.messageId() })).toEqual({ applied: true, code: 'cancelled', generation: 1 });
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', reason: 'user' });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('deduplicates against the confirmed Jira time even across opposite clock offsets', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		const base = h.event();
		// Два события без ID записи истории по краям допуска: разница 18 секунд,
		// но оба относятся к одной записи истории 58957.
		await h.coordinator.accept({ ...base, changelogId: undefined, transitionedAt: base.transitionedAt - 9_000 });
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'waiting', transitionId: '58957' });
		const again = { ...base, changelogId: undefined, transitionedAt: base.transitionedAt + 9_000 };
		expect(await h.coordinator.accept(again)).toEqual({ accepted: false, reason: 'duplicate', generation: 1 });
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'waiting' });
		expect(h.world.cardTexts()).toHaveLength(1);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('starts a new attempt for a re-entry and supersedes the previous waiting attempt', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.advance(10 * MINUTE);
		reenterStatus(h);
		const result = await h.coordinator.accept({ ...h.event(), transitionedAt: Date.now(), changelogId: undefined });
		expect(result).toEqual({ accepted: true, reason: 'accepted', generation: 2 });
		await h.alarm();
		const status = await h.status();
		expect(status.attempt).toMatchObject({ generation: 2, phase: 'waiting', transitionId: '59052', deadline: Date.now() + ATTEMPT_TTL_MS });
		expect(status.pulls.map((pull) => [pull.repo, pull.number, pull.headSha])).toEqual([[SOTBISRV, 12, SHA_SRV], [TIMETABLE, 7, SHA_TT]]);
		expect(h.world.cardTexts()).toHaveLength(2);
		expect(h.world.cardTexts()[0]).toContain('⏹ Ожидание отменено');
		expect(h.world.cardTexts()[0]).toContain('заменена новой попыткой');
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('keeps Cancel valid while a newer attempt is still unverified', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		reenterStatus(h);
		expect(await h.coordinator.accept({ ...h.event(), transitionedAt: Date.now(), changelogId: undefined })).toMatchObject({ accepted: true, generation: 2 });
		expect((await h.status()).attempt).toMatchObject({ generation: 2, phase: 'verifying', transitionId: null });
		expect(await h.coordinator.cancel({ generation: 1, messageId: h.messageId() })).toEqual({ applied: true, code: 'cancelled', generation: 1 });
		expect((await h.status()).generation).toBe(2);
	});

	it('does not start attempts while the integration is disabled or misconfigured', async () => {
		const h = setup();
		const disabled = { ...env, JIRA_MERGE_ENABLED: 'false' } as unknown as Env;
		const misconfigured = { ...env, JIRA_MERGE_REPOSITORIES: 'SOTBI-LLC/sotbisrv,,SOTBI-LLC/timetable' } as unknown as Env;
		await runInDurableObject(h.coordinator, async (_instance, state) => {
			expect(await new JiraMergeCoordinator(state, disabled).accept(h.event())).toEqual({ accepted: false, reason: 'disabled' });
			expect(await new JiraMergeCoordinator(state, misconfigured).accept(h.event())).toEqual({ accepted: false, reason: 'configuration' });
		});
		expect((await h.status()).generation).toBe(0);
		expect(h.world.calls).toHaveLength(0);
	});

	it('keeps attempts of two issues independent', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		h.world.addPull(TIMETABLE, { number: 9, headRef: 'BH-1955-timetable' }, SHA_TT_9);
		h.world.passCi(TIMETABLE, SHA_TT_9);
		h.world.otherIssues.set('BH-1955', { id: '30777', statusId: '10500' });
		const other = getJiraMergeCoordinator(env, '30777');
		await h.coordinator.accept(h.event());
		await other.accept(transitionEvent({ issueId: '30777', issueKey: 'BH-1955' }));
		await runDurableObjectAlarm(other);
		expect((await other.status()).attempt).toMatchObject({ issueKey: 'BH-1955', generation: 1, phase: 'succeeded' });
		expect((await other.status()).pulls.map((pull) => [pull.repo, pull.number])).toEqual([[TIMETABLE, 9]]);
		expect((await h.status()).attempt?.phase).toBe('verifying');
		await h.alarm();
		const first = await h.status();
		expect(first.attempt).toMatchObject({ issueKey: 'BH-1942', generation: 1, phase: 'waiting' });
		expect(first.pulls.map((pull) => [pull.repo, pull.number])).toEqual([[SOTBISRV, 12], [TIMETABLE, 7]]);
		expect(h.world.mergeCalls().map((call) => call.path)).toEqual([`/repos/${TIMETABLE}/pulls/9/merge`]);
	});
});

describe('verification and discovery', () => {
	it('confirms the transition by Jira history, snapshots the group and waits for the rest of CI', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'waiting', stage: 'recheck', transitionId: '58957', nextCheckAt: NOW + CHECK_INTERVAL_MS, failures: 0 });
		expect(status.pulls.map((pull) => [pull.repo, pull.number, pull.headSha, pull.status, pull.detail])).toEqual([
			[SOTBISRV, 12, SHA_SRV, 'ready', null],
			[TIMETABLE, 7, SHA_TT, 'waiting', 'CI выполняется: CI / build'],
		]);
		expect(h.world.cardTexts()).toHaveLength(1);
		const card = h.world.cardTexts()[0]!;
		expect(card).toContain('следующая проверка 09:02 МСК');
		expect(card).toContain('sotbisrv#12 (feature/BH-1942) — готов к слиянию');
		expect(card).toContain('timetable#7 (fix/BH-1942) — ⏳ ожидает: CI выполняется: CI / build');
		expect(h.world.callsTo('/actions/workflows')).toHaveLength(0);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('reads only the configured repositories and never beyond the list', async () => {
		const h = setup();
		await reachWaiting(h);
		const listed = h.world.listCalls().map((call) => call.path.split('/').slice(2, 4).join('/'));
		expect(listed).toEqual(['sotbisrv', 'timetable', 'motivation', 'parser1c', 'reporter', 'excelgen', 'notifier'].map((name) => `${ORG}/${name}`));
	});

	it('stops before any merge when the group is empty, too large or the search is incomplete', async () => {
		const empty = setup();
		await reachWaiting(empty);
		expect((await empty.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'no_pulls' });
		expect(empty.world.cardTexts()[0]).toContain('открытых PR с ключом задачи не найдено');

		const large = setup();
		for (let number = 1; number <= 11; number += 1) large.world.addPull(SOTBISRV, { number, headRef: `BH-1942-${number}` });
		await reachWaiting(large);
		expect((await large.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'too_many_pulls' });

		const incomplete = setup();
		readyTwoPulls(incomplete.world);
		incomplete.world.githubOutage = '401';
		await reachWaiting(incomplete);
		expect((await incomplete.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'search_incomplete' });
		expect(incomplete.world.cardTexts()[0]).toContain('не удалось получить полный список PR');
		expect(incomplete.world.mergeCalls()).toHaveLength(0);
	});

	it('treats a rate-limited list as a temporary failure and keeps searching after it', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.githubOutage = '403_rate_limit';
		await h.coordinator.accept(h.event());
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'discovering', failures: 1, nextCheckAt: NOW + 200_000 });
		h.world.githubOutage = null;
		h.advance(200_000);
		await h.alarm();
		expect((await h.status()).attempt?.phase).toBe('succeeded');
	});

	it.each([
		['draft', 'sotbisrv#12: черновик'],
		['conflict', 'sotbisrv#12: конфликт с master'],
		['ci_failed', 'sotbisrv#12: CI: CI / build: failure'],
		['fork', 'sotbisrv#12: исходная ветка из другого репозитория (форк)'],
		['squash_disabled', 'sotbisrv#12: squash запрещён настройками репозитория'],
	])('blocks the whole group on %s without merge requests', async (scenario, note) => {
		const h = setup();
		readyTwoPulls(h.world);
		const pull = h.world.findPull(SOTBISRV, 12)!;
		if (scenario === 'draft') pull.draft = true;
		if (scenario === 'conflict') pull.mergeable = false;
		if (scenario === 'ci_failed') h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
		if (scenario === 'fork') pull.headRepo = 'contributor/sotbisrv';
		if (scenario === 'squash_disabled') h.world.repositories.get(SOTBISRV)!.allow_squash_merge = false;
		await reachWaiting(h);
		const attempt = (await h.status()).attempt!;
		expect(attempt).toMatchObject({ phase: 'blocked', reason: scenario, note });
		expect((await h.status()).pulls.map((pull) => pull.status)).toEqual(['blocked', 'ready']);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(await h.alarm()).toBe(false);
	});

	it.each([['skipped', 'skipped'], ['neutral', 'neutral']])('does not treat a %s-only CI result as a passed one', async (_name, conclusion) => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'completed', conclusion]]);
		await reachWaiting(h);
		expect((await h.status()).pulls.map((pull) => [pull.status, pull.detail])).toEqual([
			['ready', null],
			['waiting', 'нет результатов CI для этой версии'],
		]);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('honors a failed aggregate status even when the visible statuses are successful', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.statuses.set(`${TIMETABLE}@${SHA_TT}`, [{ id: 1, context: 'lint', state: 'success', updated_at: '2026-12-30T06:00:00Z' }]);
		h.world.statusAggregate = 'failure';
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'ci_failed', note: 'timetable#7: CI: сводный статус коммита: failure' });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('postpones verification while Jira is transiently down and proceeds after recovery', async () => {
		const h = setup();
		await h.coordinator.accept(h.event());
		h.world.jiraOutage = '503';
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'verifying', failures: 1, nextCheckAt: NOW + CHECK_INTERVAL_MS });
		h.world.jiraOutage = null;
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'no_pulls', failures: 0 });
	});

	it('blocks when Jira denies access or does not confirm the transition', async () => {
		const denied = setup();
		await denied.coordinator.accept(denied.event());
		denied.world.jiraOutage = '401';
		await denied.alarm();
		expect((await denied.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_unavailable' });
		expect(denied.world.listCalls()).toHaveLength(0);

		const stale = setup();
		await stale.coordinator.accept(stale.event());
		stale.world.issue.statusId = '3';
		await stale.alarm();
		expect((await stale.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'not_confirmed' });
		expect(stale.world.cardTexts()[0]).toContain('переход не подтверждён историей Jira');
	});

	it('refuses a transition that cannot be told apart from another entry from the same status', async () => {
		const h = setup();
		const event = h.event();
		h.world.history.push(
			{ id: '58958', created: event.transitionedAt + 1_000, items: [{ field: 'status', fieldId: 'status', from: '10500', to: '10100' }] },
			{ id: '58959', created: event.transitionedAt + 2_000, items: [{ field: 'status', fieldId: 'status', from: '10100', to: '10500' }] },
		);
		await h.coordinator.accept(event);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'not_confirmed' });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});
});

describe('waiting round', () => {
	it('re-checks every two minutes and ignores an earlier alarm', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		const before = h.world.calls.length;
		h.advance(CHECK_INTERVAL_MS - 1_000);
		await h.alarm();
		expect(h.world.calls).toHaveLength(before);
		h.advance(1_000);
		h.world.passCi(TIMETABLE, SHA_TT);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded' });
	});

	it('backs off exponentially on transient GitHub failures and keeps the group', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.world.githubOutage = '503';
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', failures: 1, nextCheckAt: NOW + 2 * CHECK_INTERVAL_MS });
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', failures: 2, nextCheckAt: NOW + 4 * CHECK_INTERVAL_MS });
		h.advance(2 * CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', failures: 3, nextCheckAt: NOW + 8 * CHECK_INTERVAL_MS });
		expect((await h.status()).pulls.map((pull) => pull.headSha)).toEqual([SHA_SRV, SHA_TT]);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('expires after an hour without merging, even on a late API answer', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.advance(ATTEMPT_TTL_MS - CHECK_INTERVAL_MS);
		h.world.passCi(TIMETABLE, SHA_TT);
		let answeredLate = false;
		h.world.onRequest = async (call) => {
			if (!answeredLate && call.path.endsWith('/check-runs')) {
				answeredLate = true;
				h.advance(CHECK_INTERVAL_MS + 10_000);
			}
		};
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'expired', reason: null });
		expect(Date.now()).toBe(NOW + ATTEMPT_TTL_MS + 10_000);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(h.world.cardTexts()[0]).toContain('Истёк час ожидания');
		expect(await h.alarm()).toBe(false);
	});

	it('never sends the first merge request after the deadline, even when readiness was confirmed just before', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			h.world.findPull(SOTBISRV, 12)!.mergeable = reads === 2 ? null : true;
		};
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', stage: 'recheck' });
		expect(h.world.mergeCalls()).toHaveLength(0);
		h.advance(61 * MINUTE);
		expect(await h.alarm()).toBe(true);
		expect((await h.status()).attempt).toMatchObject({ phase: 'expired', mergesStartedAt: null });
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(await h.alarm()).toBe(false);
	});

	it('expires at sixty minutes when a backoff extends past the deadline, without extra alarms', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.world.githubOutage = '503';
		h.advance(59 * MINUTE);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', nextCheckAt: NOW + 61 * MINUTE });
		h.advance(MINUTE);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'expired', mergesStartedAt: null });
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(await h.alarm()).toBe(false);
	});

	it.each([
		['added', `excelgen#3: найден новый PR`],
		['removed', 'timetable#7: PR закрыт или переведён на другую базу'],
		['sha_changed', 'timetable#7: появился новый коммит'],
	])('stops the whole group when a pull is %s', async (change, note) => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		if (change === 'added') h.world.addPull(EXCELGEN, { number: 3, headRef: 'BH-1942' });
		if (change === 'removed') h.world.findPull(TIMETABLE, 7)!.state = 'closed';
		if (change === 'sha_changed') h.world.findPull(TIMETABLE, 7)!.headSha = SHA_TT_2;
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed', note });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('stops when a pull is re-targeted to another base or the repository scope changes', async () => {
		const retargeted = setup();
		twoPullsWithRunningCi(retargeted.world);
		await reachWaiting(retargeted);
		retargeted.world.findPull(SOTBISRV, 12)!.baseRef = 'develop';
		retargeted.advance(CHECK_INTERVAL_MS);
		await retargeted.alarm();
		expect((await retargeted.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed' });
		expect(retargeted.world.mergeCalls()).toHaveLength(0);

		const rescoped = setup();
		twoPullsWithRunningCi(rescoped.world);
		await reachWaiting(rescoped);
		rescoped.advance(CHECK_INTERVAL_MS);
		await runInDurableObject(rescoped.coordinator, async (_instance, state) => {
			await new JiraMergeCoordinator(state, { ...env, JIRA_MERGE_REPOSITORIES: SOTBISRV } as unknown as Env).alarm();
		});
		expect((await rescoped.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'scope_changed' });
		expect(rescoped.world.mergeCalls()).toHaveLength(0);
	});

	it('never merges from cache: the issue left the status or Jira is unavailable', async () => {
		const left = setup();
		twoPullsWithRunningCi(left.world);
		await reachWaiting(left);
		left.world.passCi(TIMETABLE, SHA_TT);
		left.world.issue.statusId = '3';
		left.advance(CHECK_INTERVAL_MS);
		await left.alarm();
		expect((await left.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_left_status' });
		expect(left.world.cardTexts()[0]).toContain('задача покинула Ready to PROD');
		expect(left.world.listCalls()).toHaveLength(7);
		expect(left.world.mergeCalls()).toHaveLength(0);

		const down = setup();
		twoPullsWithRunningCi(down.world);
		await reachWaiting(down);
		down.world.passCi(TIMETABLE, SHA_TT);
		const before = down.world.calls.length;
		down.world.jiraOutage = '503';
		down.advance(CHECK_INTERVAL_MS);
		await down.alarm();
		// Два чтения Jira и правка карточки; ни одного обращения к GitHub.
		expect(down.world.calls).toHaveLength(before + 3);
		expect(down.world.listCalls()).toHaveLength(7);
		expect((await down.status()).attempt).toMatchObject({ phase: 'waiting', failures: 1 });
		down.world.jiraOutage = '401';
		down.advance(CHECK_INTERVAL_MS);
		await down.alarm();
		expect((await down.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_unavailable' });
		expect(down.world.mergeCalls()).toHaveLength(0);
	});
});

describe('final verification before the first merge request', () => {
	it('does not merge when the issue leaves the status while CI is being read', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/check-runs')) h.world.issue.statusId = '3';
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_left_status', mergesStartedAt: null });
	});

	it('re-checks Jira after a wait caused by GitHub recomputing mergeability', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			h.world.findPull(SOTBISRV, 12)!.mergeable = reads === 2 ? null : true;
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', stage: 'recheck' });
		h.world.issue.statusId = '3';
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_left_status' });
	});

	it('does not allow a stale discovery after a failed initial list once the issue left the status', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.failingListPage = 1;
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'discovering', failures: 1 });
		expect(h.world.mergeCalls()).toHaveLength(0);
		h.world.failingListPage = null;
		h.world.issue.statusId = '3';
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'jira_left_status' });
	});

	it('detects a new matching PR created while CI is being read, before any merge request', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/check-runs') && !h.world.findPull(EXCELGEN, 76)) h.world.addPull(EXCELGEN, { number: 76, headRef: 'BH-1942' });
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed', note: 'excelgen#76: найден новый PR' });
	});

	it('stops with zero requests when the second pull changed during a wait for GitHub', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			h.world.findPull(SOTBISRV, 12)!.mergeable = reads === 2 ? null : true;
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(0);
		h.world.onRequest = null;
		h.world.findPull(TIMETABLE, 7)!.headSha = SHA_NEW;
		h.world.passCi(TIMETABLE, SHA_NEW);
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed', note: 'timetable#7: появился новый коммит' });
	});

	it('stops with zero requests when squash is disabled on the second repository after its CI passed', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		h.world.repositories.get(TIMETABLE)!.allow_squash_merge = false;
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'squash_disabled', note: 'timetable#7: squash запрещён настройками репозитория' });
	});

	it('stops with zero requests when a repository is archived before the first merge', async () => {
		const h = setup();
		twoPullsWithRunningCi(h.world);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		h.world.repositories.get(SOTBISRV)!.archived = true;
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'squash_disabled', note: 'sotbisrv#12: squash запрещён настройками репозитория' });
	});

	it('preserves the SHA seen on a successful page when another repository is temporarily inaccessible', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/timetable/pulls')) h.world.githubOutage = '503';
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'discovering', failures: 1 });
		h.world.onRequest = null;
		h.world.githubOutage = null;
		// Новый коммит в уже прочитанном репозитории во время поиска: снимок сохраняет первую версию.
		h.world.findPull(SOTBISRV, 12)!.headSha = SHA_NEW;
		h.world.passCi(SOTBISRV, SHA_NEW);
		h.advance(2 * MINUTE);
		await h.alarm();
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed', note: 'sotbisrv#12: появился новый коммит' });
	});

	it('stops the remaining merges, but keeps the confirmed one, when a later pull changes between requests', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let merged = false;
		h.world.onRequest = (call) => {
			if (call.method === 'PUT') merged = true;
			else if (merged && call.path.endsWith('/pulls/7')) h.world.findPull(TIMETABLE, 7)!.headSha = SHA_NEW;
		};
		await reachWaiting(h);
		expect(h.world.mergeCalls()).toHaveLength(1);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'partial', reason: 'precondition', note: 'timetable#7: появился новый коммит' });
		expect(status.pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['merged', mergeSha(12)],
			['failed', 'precondition'],
		]);
	});
});

describe('subrequest budget', () => {
	it('resumes a 50-repository scan and fully paginated CI without claiming an unsent merge', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		const repositories = [...REPOSITORIES, ...Array.from({ length: 43 }, (_, i) => `org/repo-${i}`)];
		const config = { ...env, JIRA_MERGE_REPOSITORIES: repositories.join(',') } as Env;
		h.world.pageCap = 1;
		h.world.setChecks(TIMETABLE, SHA_TT, Array.from({ length: 20 }, (_, i) => [`CI / test-${i}`, 'completed', 'success']));
		h.world.statuses.set(`${TIMETABLE}@${SHA_TT}`, Array.from({ length: 20 }, (_, id) => ({
			id, context: `check-${id}`, state: 'success', updated_at: new Date(NOW).toISOString(),
		})));

		await runInDurableObject(h.coordinator, async (_, state) => {
			await new JiraMergeCoordinator(state, config).accept(h.event());
			for (let round = 0; round < 12; round++) {
				h.advance(1_000);
				const before = h.world.calls.length;
				const coordinator = new JiraMergeCoordinator(state, config);
				await coordinator.alarm();
				expect(h.world.calls.length - before).toBeLessThanOrEqual(50);
				const status = await coordinator.status();
				expect(status.pulls.filter((row) => row.intentAt !== null)).toHaveLength(h.world.mergeCalls().length);
				if (status.attempt?.phase === 'succeeded') break;
			}
		});
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(h.world.mergeCalls()).toHaveLength(2);
		expect(h.world.listCalls().some((call) => call.path === '/repos/org/repo-42/pulls')).toBe(true);
	});

	it('keeps every alarm within the Free-plan budget for seven ready pulls and merges them all', async () => {
		const h = setup();
		for (const [index, repo] of REPOSITORIES.entries()) {
			h.world.addPull(repo, { number: index + 1, headRef: 'BH-1942' }, gitSha(String(index)));
			h.world.passCi(repo, gitSha(String(index)));
		}
		await h.coordinator.accept(h.event());
		const perAlarm = await drain(h);
		expect(perAlarm.length).toBeGreaterThan(1);
		expect(Math.max(...perAlarm)).toBeLessThanOrEqual(50);
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded' });
		expect(h.world.mergeCalls()).toHaveLength(7);
	});

	it('keeps every alarm within the Free-plan budget at the group size limit', async () => {
		const h = setup();
		for (let number = 1; number <= 10; number += 1) {
			const repo = REPOSITORIES[number % REPOSITORIES.length]!;
			h.world.addPull(repo, { number, headRef: 'BH-1942' }, gitSha(`n${number}`));
			h.world.passCi(repo, gitSha(`n${number}`));
		}
		await h.coordinator.accept(h.event());
		const perAlarm = await drain(h, 20);
		expect(Math.max(...perAlarm)).toBeLessThanOrEqual(50);
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded' });
		expect(h.world.mergeCalls()).toHaveLength(10);
	});
});
