import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JiraMergeCoordinator } from '../src/jira/coordinator';
import type { Env } from '../src/env';
import type { AttemptRow } from '../src/jira/store';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS } from '../src/jira/schedule';
import { reachWaiting, setup } from './jira-harness';
import type { Harness } from './jira-harness';
import { NOW, SOTBISRV, SHA_SRV, SHA_TT, TIMETABLE, mergeSha, readyTwoPulls } from './jira-world';

afterEach(() => vi.restoreAllMocks());

const INTERNAL = (instance: JiraMergeCoordinator) => instance as unknown as { prepareMerge(attempt: AttemptRow): Promise<void> };

function waitingWithCi(h: Harness): void {
	readyTwoPulls(h.world);
	h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
}

function withMergeToken(h: Harness): void {
	for (const call of h.world.callsTo('api.github.com')) expect(call.headers.Authorization).toBe('Bearer test-merge-token');
}

describe('merging', () => {
	it('squashes every pull with the pinned SHA, keeps one card and never dispatches workflows', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'succeeded', reason: null, mergesStartedAt: NOW });
		expect(status.pulls.map((pull) => [pull.repo, pull.number, pull.status, pull.resultCode, pull.intentAt])).toEqual([
			[SOTBISRV, 12, 'merged', mergeSha(12), NOW],
			[TIMETABLE, 7, 'merged', mergeSha(7), NOW],
		]);
		expect(h.world.mergeCalls().map((call) => [call.path, call.body])).toEqual([
			[`/repos/${SOTBISRV}/pulls/12/merge`, { merge_method: 'squash', sha: SHA_SRV }],
			[`/repos/${TIMETABLE}/pulls/7/merge`, { merge_method: 'squash', sha: SHA_TT }],
		]);
		expect(h.world.messages).toHaveLength(1);
		expect(h.world.cardTexts()[0]).toContain('✅ Все PR слиты (squash)');
		expect(h.world.callsTo('editMessageText').length).toBeGreaterThanOrEqual(3);
		expect(h.world.workflowDispatches()).toHaveLength(0);
		withMergeToken(h);
	});

	it('stops the whole group before any request when a new commit appears during the final verification', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			if (reads === 2) h.world.findPull(SOTBISRV, 12)!.headSha = 'a'.repeat(39) + '2';
		};
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'group_changed', note: 'sotbisrv#12: появился новый коммит', mergesStartedAt: null });
		expect((await h.status()).pulls.map((pull) => [pull.status, pull.resultCode, pull.intentAt])).toEqual([
			['ready', null, null],
			['ready', null, null],
		]);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(h.world.cardTexts()[0]).toContain('Остановлено до слияний');
	});

	it('records the intent before the request and confirms a lost answer by reading the pull', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network_after_merge', 'ok'];
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt?.phase).toBe('succeeded');
		expect(status.pulls.map((pull) => [pull.status, pull.resultCode, pull.intentAt !== null])).toEqual([
			['merged', 'confirmed_by_read', true],
			['merged', mergeSha(7), true],
		]);
		expect(h.world.mergeCalls()).toHaveLength(2);
		expect(h.world.cardTexts()[0]).toContain('✅ Все PR слиты');
	});

	it('never resends a request whose result is unconfirmed', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network', 'ok'];
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'failed', reason: 'merge_unconfirmed', note: 'sotbisrv#12: результат не подтверждён' });
		expect(status.pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['unconfirmed', 'merge_unconfirmed'],
			['skipped', null],
		]);
		expect(h.world.cardTexts()[0]).toContain('Не подтверждено результатов: 1');
		expect(h.world.cardTexts()[0]).toContain('Подтверждено слияний: 0 из 2');
		expect(await h.alarm()).toBe(false);
		h.advance(10 * CHECK_INTERVAL_MS);
		expect(await h.alarm()).toBe(false);
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('resumes reconciliation after a restart and a GitHub outage without a second request', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network_after_merge', 'ok'];
		let merged = false;
		h.world.onRequest = (call) => {
			if (call.method === 'PUT') merged = true;
			else if (merged && call.path.endsWith('/pulls/12')) h.world.githubOutage = 'network';
		};
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', failures: 1, nextCheckAt: NOW + CHECK_INTERVAL_MS, mergesStartedAt: NOW });
		expect((await h.status()).pulls[0]).toMatchObject({ status: 'merging', intentAt: NOW, resultAt: null });
		h.world.githubOutage = null;
		h.world.onRequest = null;
		await runInDurableObject(h.coordinator, async () => undefined);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		const status = await h.status();
		expect(status.attempt?.phase).toBe('succeeded');
		expect(status.pulls.map((pull) => pull.resultCode)).toEqual(['confirmed_by_read', mergeSha(7)]);
		expect(h.world.mergeCalls()).toHaveLength(2);
	});

	it('reports partial success when GitHub rejects the second pull', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['ok', 'reject'];
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'partial', reason: 'merge_rejected', note: 'timetable#7: GitHub отклонил запрос' });
		expect(status.pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['merged', mergeSha(12)],
			['failed', 'github_405'],
		]);
		const card = h.world.cardTexts()[0]!;
		expect(card).toContain('⚠️ Слияние выполнено частично');
		expect(card).toContain('Подтверждено слияний: 1 из 2.');
		expect(h.world.messages[0]!.reply_markup?.inline_keyboard).toEqual([]);
		expect(h.world.workflowDispatches()).toHaveLength(0);
	});

	it('waits while GitHub recomputes mergeability before the request, staying cancellable', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			h.world.findPull(SOTBISRV, 12)!.mergeable = reads === 2 ? null : true;
		};
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'waiting', stage: 'recheck', nextCheckAt: NOW + CHECK_INTERVAL_MS, mergesStartedAt: null });
		expect(h.world.mergeCalls()).toHaveLength(0);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(h.world.mergeCalls()).toHaveLength(2);
	});
});

describe('cancel', () => {
	it('cancels a waiting attempt from its own card and prevents later merges', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		expect(await h.coordinator.cancel({ generation: 1, messageId: h.messageId() })).toEqual({ applied: true, code: 'cancelled', generation: 1 });
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', reason: 'user', nextCheckAt: null });
		const before = h.world.calls.length;
		h.advance(CHECK_INTERVAL_MS);
		expect(await h.alarm()).toBe(false);
		expect(h.world.calls).toHaveLength(before);
		expect(h.world.mergeCalls()).toHaveLength(0);
		expect(h.world.cardTexts()[0]).toContain('⏹ Ожидание отменено');
		expect(h.world.cardTexts()[0]).toContain('отменено пользователем');
		expect(h.world.messages[0]!.reply_markup?.inline_keyboard.flat().map((button) => button.text)).toEqual(['Retry']);
	});

	it('rejects cancel from another message, an old generation or after merging started', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		expect(await h.coordinator.cancel({ generation: 1, messageId: h.messageId() + 1 })).toEqual({ applied: false, code: 'wrong_message' });
		expect(await h.coordinator.cancel({ generation: 2, messageId: h.messageId() })).toEqual({ applied: false, code: 'stale_generation' });
		expect((await h.status()).attempt?.phase).toBe('waiting');
		h.world.passCi(TIMETABLE, SHA_TT);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(await h.coordinator.cancel({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'wrong_phase' });
	});

	it('lets the final verification never claim an attempt that was cancelled during its checks', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		await runInDurableObject(h.coordinator, async (instance) => {
			const status = await instance.status();
			expect(status.attempt?.phase).toBe('waiting');
			expect(await instance.cancel({ generation: 1, messageId: h.messageId() })).toMatchObject({ applied: true });
			// Документированная гонка: проверка готовности уже прошла, но финальная сверка выполняется после отмены.
			await INTERNAL(instance).prepareMerge(status.attempt!);
		});
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', mergesStartedAt: null });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});
});

describe('retry', () => {
	it('re-verifies Jira, takes a new snapshot, creates a new card and a new deadline', async () => {
		const h = setup();
		await reachWaiting(h);
		expect((await h.status()).attempt?.reason).toBe('no_pulls');
		const oldCard = h.world.cardTexts()[0];
		h.advance(5 * 60_000);
		readyTwoPulls(h.world);
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: true, code: 'retry_scheduled', generation: 2 });
		expect((await h.status()).attempt).toMatchObject({ generation: 2, phase: 'verifying', createdBy: 'retry', changelogId: '58957', deadline: NOW + 5 * 60_000 + ATTEMPT_TTL_MS, cardStatus: 'sent' });
		expect(h.world.messages).toHaveLength(2);
		expect(h.world.cardTexts()[1]).toContain('🔧 BH-1942 · попытка №2');
		await h.alarm();
		const status = await h.status();
		expect(status.attempt).toMatchObject({ generation: 2, phase: 'succeeded', transitionId: '58957' });
		expect(h.world.mergeCalls()).toHaveLength(2);
		expect(h.world.cardTexts()[0]).toBe(oldCard);
		expect(h.world.cardTexts()[0]).toContain('Остановлено до слияний');
	});

	it('is idempotent on a double click and rejects wrong messages', async () => {
		const h = setup();
		await reachWaiting(h);
		const press = { generation: 1, messageId: h.messageId() };
		const results = await Promise.all([h.coordinator.retry(press), h.coordinator.retry(press)]);
		expect(results.map((result) => result.code).sort()).toEqual(['retry_scheduled', 'stale_generation']);
		expect((await h.status()).generation).toBe(2);
		expect(h.world.messages).toHaveLength(2);
		expect(await h.coordinator.retry({ generation: 2, messageId: h.messageId() })).toEqual({ applied: false, code: 'wrong_message' });
	});

	it('keeps the generation and the card unchanged when Retry is pressed after the issue left the status', async () => {
		const h = setup();
		await reachWaiting(h);
		readyTwoPulls(h.world);
		h.world.issue.statusId = '3';
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'not_confirmed' });
		expect((await h.status()).generation).toBe(1);
		expect(h.world.messages).toHaveLength(1);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('keeps the generation unchanged while Jira is unavailable and accepts Retry after recovery', async () => {
		const h = setup();
		await reachWaiting(h);
		readyTwoPulls(h.world);
		h.world.jiraOutage = '503';
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'jira_unavailable' });
		expect((await h.status()).generation).toBe(1);
		expect(h.world.messages).toHaveLength(1);
		h.world.jiraOutage = null;
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toMatchObject({ applied: true, generation: 2 });
	});

	it('is refused for active attempts and partial merges but allowed after an unconfirmed request', async () => {
		const active = setup();
		waitingWithCi(active);
		await reachWaiting(active);
		expect(await active.coordinator.retry({ generation: 1, messageId: active.messageId() })).toEqual({ applied: false, code: 'wrong_phase' });

		const partial = setup();
		readyTwoPulls(partial.world);
		partial.world.mergeQueue = ['ok', 'reject'];
		await reachWaiting(partial);
		expect((await partial.status()).attempt?.phase).toBe('partial');
		expect(await partial.coordinator.retry({ generation: 1, messageId: partial.messageId() })).toEqual({ applied: false, code: 'wrong_phase' });

		const unconfirmed = setup();
		readyTwoPulls(unconfirmed.world);
		unconfirmed.world.mergeQueue = ['network', 'ok'];
		await reachWaiting(unconfirmed);
		expect((await unconfirmed.status()).attempt?.phase).toBe('failed');
		unconfirmed.world.mergeQueue = ['ok', 'ok'];
		expect(await unconfirmed.coordinator.retry({ generation: 1, messageId: unconfirmed.messageId() })).toMatchObject({ applied: true, generation: 2 });
		await unconfirmed.alarm();
		expect((await unconfirmed.status()).attempt).toMatchObject({ generation: 2, phase: 'succeeded' });
		expect(unconfirmed.world.mergeCalls()).toHaveLength(3);
	});
});

describe('card delivery', () => {
	it('keeps merging when the card cannot be edited', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.telegramOutage = '400';
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded', cardStatus: 'failed' });
		expect(h.world.mergeCalls()).toHaveLength(2);
		expect(h.world.messages).toHaveLength(1);
	});

	it('treats a not-modified answer as a delivered edit', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.telegramOutage = 'not_modified';
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded', cardStatus: 'sent' });
	});

	it('retries a transient send failure once on the next update', async () => {
		const h = setup();
		h.world.telegramOutage = 'network';
		await h.coordinator.accept(h.event());
		expect((await h.status()).attempt).toMatchObject({ phase: 'verifying', cardStatus: 'none', cardAttempts: 1 });
		h.world.telegramOutage = null;
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', cardStatus: 'sent', cardAttempts: 2 });
		expect(h.world.cardTexts()[0]).toContain('Остановлено до слияний');

		const gone = setup();
		gone.world.telegramOutage = 'network';
		await gone.coordinator.accept(gone.event());
		await gone.alarm();
		expect((await gone.status()).attempt).toMatchObject({ phase: 'blocked', cardStatus: 'failed', cardAttempts: 2 });
		expect(gone.world.callsTo('sendMessage')).toHaveLength(2);
	});
});

describe('disable switch', () => {
	const disabledEnv = () => ({ ...env, JIRA_MERGE_ENABLED: 'false' }) as unknown as Env;

	it('stops an active wait, refuses Retry and leaves existing releases untouched', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		h.world.passCi(TIMETABLE, SHA_TT);
		await runInDurableObject(h.coordinator, async (instance, state) => {
			await new JiraMergeCoordinator(state, disabledEnv()).alarm();
			expect(await new JiraMergeCoordinator(state, disabledEnv()).retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'disabled' });
		});
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', reason: 'disabled' });
		expect(h.world.cardTexts()[0]).toContain('автослияние выключено');
		h.advance(CHECK_INTERVAL_MS);
		expect(await h.alarm()).toBe(false);
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('sends no merge request when switched off while waiting for GitHub to recompute mergeability', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		let reads = 0;
		h.world.onRequest = (call) => {
			if (!call.path.endsWith('/pulls/12')) return;
			reads += 1;
			h.world.findPull(SOTBISRV, 12)!.mergeable = reads === 2 ? null : true;
		};
		await reachWaiting(h);
		expect((await h.status()).attempt?.phase).toBe('waiting');
		h.world.onRequest = null;
		h.advance(CHECK_INTERVAL_MS);
		await runInDurableObject(h.coordinator, async (_instance, state) => {
			await new JiraMergeCoordinator(state, disabledEnv()).alarm();
		});
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', reason: 'disabled', mergesStartedAt: null });
		expect(h.world.mergeCalls()).toHaveLength(0);
	});
});
