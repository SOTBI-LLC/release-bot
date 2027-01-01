import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JiraMergeCoordinator } from '../src/jira/coordinator';
import { SUBREQUEST_BUDGET } from '../src/jira/config';
import type { Env } from '../src/env';
import type { AttemptRow, CoordinatorStore } from '../src/jira/store';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS } from '../src/jira/schedule';
import { reachWaiting, setup } from './jira-harness';
import type { Harness } from './jira-harness';
import { NOW, REPOSITORIES, SOTBISRV, SHA_SRV, SHA_TT, SHA_TT_9, TIMETABLE, mergeSha, readyTwoPulls } from './jira-world';
import type { Call } from './jira-world';

afterEach(() => vi.restoreAllMocks());

type Internals = { spent: number; syncCard(generation: number): Promise<void>; revalidateMerge(attempt: AttemptRow): Promise<string> };

const INTERNAL = (instance: JiraMergeCoordinator) => instance as unknown as Internals & { prepareMerge(attempt: AttemptRow): Promise<void> };

function waitingWithCi(h: Harness): void {
	readyTwoPulls(h.world);
	h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
}

function withMergeToken(h: Harness): void {
	// Отбор по host: в pathname запросов GitHub нет имени сервера, и поиск по подстроке ничего не находил.
	const github = h.world.callsToHost('api.github.com');
	expect(github.length).toBeGreaterThan(0);
	for (const call of github) expect(call.headers.Authorization).toBe('Bearer test-merge-token');
}

/** Обращения к Jira и GitHub с позиции `from` в порядке выполнения; Telegram не учитывается. */
function apiKinds(h: Harness, from: number): string[] {
	return h.world.calls.slice(from).flatMap((call: Call) => {
		const url = new URL(call.url);
		if (url.hostname === 'bazys.atlassian.net') return [url.pathname.includes('/changelog') ? 'jira:history' : 'jira:issue'];
		if (url.hostname !== 'api.github.com') return [];
		if (call.method === 'PUT') return ['merge'];
		if (url.pathname.endsWith('/pulls')) return ['list'];
		if (url.pathname.endsWith('/check-runs')) return ['ci:runs'];
		if (url.pathname.endsWith('/status')) return ['ci:status'];
		return /\/pulls\/\d+$/.test(url.pathname) ? ['detail'] : ['settings'];
	});
}

/** Новый запрос после паузы: сверка Jira, все репозитории, настройки, CI той же версии, PR и сам запрос. */
const REQUEST_AFTER_PAUSE = ['jira:issue', 'jira:history', ...REPOSITORIES.map(() => 'list'), 'settings', 'ci:runs', 'ci:status', 'detail', 'merge'];

/** Пауза между запросами: sotbisrv#12 слит, а перед запросом по timetable#7 GitHub ещё вычисляет слияние. */
async function pauseBeforeSecondPull(h: Harness): Promise<void> {
	readyTwoPulls(h.world);
	let reads = 0;
	h.world.onRequest = (call) => {
		if (!call.path.endsWith('/pulls/7')) return;
		reads += 1;
		if (reads === 3) h.world.findPull(TIMETABLE, 7)!.mergeable = null;
	};
	await reachWaiting(h);
	expect((await h.status()).attempt).toMatchObject({ phase: 'merging', mergesStartedAt: NOW });
	expect(h.world.mergeCalls()).toHaveLength(1);
	h.world.onRequest = null;
	h.world.findPull(TIMETABLE, 7)!.mergeable = true;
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

	it('does not automatically resend a request when a fresh read shows the same PR still open', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network', 'ok'];
		await reachWaiting(h);
		const status = await h.status();
		expect(status.attempt).toMatchObject({ phase: 'failed', reason: 'merge_unconfirmed', note: 'sotbisrv#12: результат не подтверждён' });
		expect(status.pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['failed', 'confirmed_open'],
			['skipped', null],
		]);
		expect(h.world.cardTexts()[0]).toContain('❌ не слит');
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
		h.advance(CHECK_INTERVAL_MS);
		// Перезапуск: новый экземпляр координатора на том же хранилище — восстановление идёт только по журналу намерений.
		await runInDurableObject(h.coordinator, async (_instance, state) => {
			await new JiraMergeCoordinator(state, env).alarm();
		});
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

	it('revalidates Jira and the whole group before a new request that follows a pause', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		const before = h.world.calls.length;
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded' });
		expect(h.world.mergeCalls()).toHaveLength(2);
		// Слитый sotbisrv#12 исключается из сверки; новый запрос идёт только после чтения Jira, всех репозиториев и CI той же версии.
		expect(apiKinds(h, before)).toEqual(REQUEST_AFTER_PAUSE);
	});

	it('withholds the next request when the issue left Ready to PROD during a pause between requests', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.issue.statusId = '10100';
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'jira_left_status', note: 'следующий запрос слияния не отправлен' });
		expect((await h.status()).pulls.map((pull) => pull.status)).toEqual(['merged', 'skipped']);
		expect(h.world.mergeCalls()).toHaveLength(1);
		expect(h.world.cardTexts()[0]).toContain('Слияние выполнено частично');
		expect(h.world.cardTexts()[0]).toContain('задача покинула Ready to PROD');
		expect(await h.alarm()).toBe(false);
	});

	it('withholds the next request when a new pull joins the group during a pause between requests', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.addPull(TIMETABLE, { number: 9, headRef: 'fix/BH-1942-typo' }, SHA_TT_9);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'group_changed', note: 'timetable#9: найден новый PR' });
		expect((await h.status()).pulls.map((pull) => pull.status)).toEqual(['merged', 'skipped']);
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('waits without a new request while Jira is unavailable at the revalidation', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.jiraOutage = '503';
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', failures: 1, nextCheckAt: NOW + CHECK_INTERVAL_MS + 120_000 });
		expect(h.world.mergeCalls()).toHaveLength(1);
		h.world.jiraOutage = null;
		h.advance(120_000);
		await h.alarm();
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(h.world.mergeCalls()).toHaveLength(2);
	});

	it('splits the revalidation into budgeted steps, keeps the listing position and rereads Jira on resume', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		await runInDurableObject(h.coordinator, async (instance) => {
			const internal = INTERNAL(instance);
			// Бюджета хватает на чтение Jira и один репозиторий: раунд продолжится со следующего срабатывания.
			internal.spent = SUBREQUEST_BUDGET - 3;
			expect(await internal.revalidateMerge((await instance.status()).attempt!)).toBe('postponed');
			expect((await instance.status()).attempt).toMatchObject({ stage: 'recheck', cursor: 1, nextCheckAt: NOW });
			const before = h.world.calls.length;
			internal.spent = 0;
			expect(await internal.revalidateMerge((await instance.status()).attempt!)).toBe('ok');
			// Позиция обхода сохранена, но переход в Jira читается заново даже после секундной паузы.
			expect(h.world.calls.slice(before).map((call) => call.path)).toEqual([
				'/rest/api/3/issue/BH-1942',
				'/rest/api/3/issue/BH-1942/changelog',
				...REPOSITORIES.slice(1).map((repo) => `/repos/${repo}/pulls`),
			]);
			expect((await instance.status()).attempt).toMatchObject({ stage: 'recheck', cursor: REPOSITORIES.length });
			expect(h.world.mergeCalls()).toHaveLength(1);
		});
	});

	it('restarts the revalidation from Jira and every repository after a transient failure in the middle of it', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		let failing = true;
		h.world.onRequest = (call) => {
			if (failing && call.path.endsWith('/parser1c/pulls')) {
				failing = false;
				h.world.githubOutage = '503';
			}
		};
		const before = h.world.calls.length;
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		// Сбой посреди сверки: позиция сброшена, запрос не отправлен, повтор — по Retry-After.
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', stage: 'recheck', cursor: 0, failures: 1, nextCheckAt: NOW + CHECK_INTERVAL_MS + 120_000 });
		expect(h.world.mergeCalls()).toHaveLength(1);
		expect(apiKinds(h, before)).toEqual(['jira:issue', 'jira:history', 'list', 'list', 'list', 'list']);
		h.world.onRequest = null;
		h.world.githubOutage = null;
		// За время задержки задача покинула Ready to PROD: возобновление с сохранённой позиции пропустило бы сверку Jira.
		h.world.issue.statusId = '10100';
		const resumed = h.world.calls.length;
		h.advance(120_000);
		await h.alarm();
		expect(apiKinds(h, resumed)).toEqual(['jira:issue', 'jira:history']);
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'jira_left_status', note: 'следующий запрос слияния не отправлен' });
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('restarts the revalidation when the alarm after a budget hop arrives later than the round stays fresh', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		await runInDurableObject(h.coordinator, async (instance) => {
			const internal = INTERNAL(instance);
			internal.spent = SUBREQUEST_BUDGET - 3;
			expect(await internal.revalidateMerge((await instance.status()).attempt!)).toBe('postponed');
			expect((await instance.status()).attempt).toMatchObject({ stage: 'recheck', cursor: 1 });
		});
		const before = h.world.calls.length;
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		// Alarm опоздал на весь интервал: позиция шага устарела, обход начинается с первого репозитория.
		expect(apiKinds(h, before)).toEqual(REQUEST_AFTER_PAUSE);
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded', cursor: 0 });
	});

	it('discards a round that becomes stale while reading CI before the next PUT', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.advance(CHECK_INTERVAL_MS);
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/status')) {
				h.advance(CHECK_INTERVAL_MS);
				h.world.issue.statusId = '10100';
			}
		};
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', cursor: 0 });
		expect(h.world.mergeCalls()).toHaveLength(1);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'jira_left_status' });
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('withholds the next request when CI of the same SHA fails during a pause between requests', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'completed', 'failure']]);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'ci_failed', note: 'timetable#7: CI: CI / build: failure' });
		expect((await h.status()).pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['merged', mergeSha(12)],
			['failed', 'ci_failed'],
		]);
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('withholds the next merge if the base changes during the final CI read without a new commit', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.onRequest = (call) => {
			if (call.path.endsWith(`/commits/${SHA_TT}/status`)) h.world.findPull(TIMETABLE, 7)!.baseRef = 'develop';
		};
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		const status = await h.status();
		expect(h.world.mergeCalls()).toHaveLength(1);
		expect(status.attempt).toMatchObject({ phase: 'partial', reason: 'precondition', note: 'timetable#7: изменена базовая ветка' });
		expect(status.pulls[1]).toMatchObject({ status: 'failed', headSha: SHA_TT, intentAt: null });
	});

	it('rechecks CI before every remaining request even without a pause', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.onRequest = (call) => {
			// Сразу после запроса по первому PR проверка второго перезапущена и провалена — SHA тот же.
			if (call.method === 'PUT') h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'completed', 'failure']]);
		};
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'ci_failed' });
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('waits while CI of a remaining pull is running again and merges after it passes', async () => {
		const h = setup();
		await pauseBeforeSecondPull(h);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', nextCheckAt: NOW + 2 * CHECK_INTERVAL_MS });
		expect(h.world.mergeCalls()).toHaveLength(1);
		h.world.passCi(TIMETABLE, SHA_TT);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt?.phase).toBe('succeeded');
		expect(h.world.mergeCalls()).toHaveLength(2);
	});

	it('marks an unresolved request as unconfirmed when the completion window closes', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network_after_merge', 'ok'];
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/pulls/12') && h.world.findPull(SOTBISRV, 12)?.merged) h.world.githubOutage = 'network';
		};
		await reachWaiting(h);
		expect((await h.status()).pulls[0]).toMatchObject({ status: 'merging', intentAt: NOW });
		h.advance(2 * ATTEMPT_TTL_MS);
		await h.alarm();
		// Ответ потерян, а окно завершения истекло: PR не остаётся «слияние…» — результат не подтверждён.
		expect((await h.status()).attempt).toMatchObject({ phase: 'unconfirmed', reason: 'github_unavailable', note: 'превышено время завершения' });
		expect((await h.status()).pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['unconfirmed', 'github_network'],
			['skipped', null],
		]);
		expect(h.world.cardTexts()[0]).toContain('❓ результат не подтверждён');
		expect(h.world.cardTexts()[0]).toContain('Не подтверждено результатов: 1. Проверьте состояние PR в GitHub.');
		expect(h.world.cardTexts()[0]).not.toContain('Слияние не выполнено');
		expect(h.world.messages[0]!.reply_markup?.inline_keyboard).toEqual([]);
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'wrong_phase' });
		expect(h.world.mergeCalls()).toHaveLength(1);
	});

	it('confirms the last outstanding merge at the completion limit without sending another PUT', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['ok', 'network_after_merge'];
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/pulls/7') && h.world.findPull(TIMETABLE, 7)?.merged) h.world.githubOutage = 'network';
		};
		await reachWaiting(h);
		expect((await h.status()).pulls[1]?.status).toBe('merging');
		h.world.onRequest = null;
		h.world.githubOutage = null;
		h.advance(2 * ATTEMPT_TTL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ phase: 'succeeded', reason: null });
		expect((await h.status()).pulls[1]).toMatchObject({ status: 'merged', resultCode: 'confirmed_by_read' });
		expect(h.world.mergeCalls()).toHaveLength(2);
	});

	it('keeps an unresolved merging attempt and its intents when ten newer attempts would be pruned', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network_after_merge', 'ok'];
		let requested = false;
		h.world.onRequest = (call) => {
			if (call.method === 'PUT') requested = true;
			else if (requested && call.path.endsWith('/pulls/12')) h.world.githubOutage = 'network';
		};
		await reachWaiting(h);
		expect((await h.status()).attempt).toMatchObject({ phase: 'merging', generation: 1 });
		h.world.githubOutage = null;
		h.world.onRequest = null;
		// Десять более новых завершённых попыток: чистка по поколению удалила бы попытку 1 вместе с журналом намерений.
		for (let generation = 2; generation <= 11; generation += 1) {
			h.advance(CHECK_INTERVAL_MS);
			expect(await h.coordinator.accept({ ...h.event(), transitionedAt: Date.now(), changelogId: undefined })).toMatchObject({ accepted: true, generation });
			expect(await h.coordinator.cancel({ generation, messageId: h.world.messages.at(-1)!.message_id })).toMatchObject({ applied: true, code: 'cancelled' });
		}
		const stored = (instance: JiraMergeCoordinator) => (instance as unknown as { store: CoordinatorStore }).store;
		await runInDurableObject(h.coordinator, async (instance) => {
			expect(stored(instance).attempt(1)).toMatchObject({ phase: 'merging' });
			expect(stored(instance).attempt(11)).toMatchObject({ phase: 'cancelled' });
			expect(
				stored(instance)
					.pulls(1)
					.map((pull) => [pull.status, pull.intentAt !== null]),
			).toEqual([
				['merging', true],
				['ready', false],
			]);
		});
		// Сверка по сохранённому намерению подтверждает слияние без повторного запроса.
		await h.alarm();
		await runInDurableObject(h.coordinator, async (instance) => {
			expect(stored(instance).attempt(1)).toMatchObject({ phase: 'succeeded' });
			expect(
				stored(instance)
					.pulls(1)
					.map((pull) => pull.resultCode),
			).toEqual(['confirmed_by_read', mergeSha(7)]);
		});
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

	it('stays available on the valid card when a delayed webhook of an older transition created a newer generation', async () => {
		const h = setup();
		waitingWithCi(h);
		await reachWaiting(h);
		h.world.setChecks(SOTBISRV, SHA_SRV, [['CI / build', 'completed', 'failure']]);
		h.advance(CHECK_INTERVAL_MS);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'blocked', reason: 'ci_failed', transitionId: '58957' });
		// Поздний webhook старого перехода создаёт поколение 2, но Jira его не подтверждает.
		const older = { ...h.event(), changelogId: '58000', fromStatusId: '3', transitionedAt: h.event().transitionedAt - 3_600_000 };
		expect(await h.coordinator.accept(older)).toMatchObject({ accepted: true, generation: 2 });
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ generation: 2, phase: 'blocked', reason: 'not_confirmed', transitionId: null });
		h.world.passCi(SOTBISRV, SHA_SRV);
		h.world.passCi(TIMETABLE, SHA_TT);
		// Действующая карточка не заблокирована: Retry подтверждает её переход и создаёт поколение за последним существующим.
		expect(await h.coordinator.retry({ generation: 1, messageId: h.world.messages[0]!.message_id })).toEqual({ applied: true, code: 'retry_scheduled', generation: 3 });
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ generation: 3, phase: 'succeeded', transitionId: '58957' });
		expect(h.world.mergeCalls()).toHaveLength(2);
		// Повторное нажатие на ту же карточку попытку не создаёт.
		expect(await h.coordinator.retry({ generation: 1, messageId: h.world.messages[0]!.message_id })).toMatchObject({ applied: false, code: 'stale_generation' });
		expect(h.world.messages).toHaveLength(3);
	});

	it('is refused for active attempts and partial merges but allowed after GitHub confirmed the PR is still open', async () => {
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

	it('schedules the second send even if the first runs only after the attempt has finished', async () => {
		const h = setup();
		await runInDurableObject(h.coordinator, async (instance, state) => {
			// Прерывание после сохранения попытки и alarm, до отправки первого сообщения.
			vi.spyOn(INTERNAL(instance), 'syncCard').mockResolvedValueOnce(undefined);
			await instance.accept(h.event());
			h.world.telegramOutage = 'network';
			await new JiraMergeCoordinator(state, env).alarm();
			expect(await state.storage.getAlarm()).toBe(NOW + 5_000);
		});
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', nextCheckAt: null, cardAttempts: 1, cardRetryAt: NOW + 5_000 });
		h.world.telegramOutage = null;
		h.advance(5_000);
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ cardStatus: 'sent', cardAttempts: 2, cardRetryAt: null });
		expect(h.world.callsTo('sendMessage')).toHaveLength(2);
		expect(h.world.messages[0]?.reply_markup?.inline_keyboard[0]?.[0]?.text).toBe('Retry');
		expect(await h.alarm()).toBe(false);
	});

	it('retries a failed final edit by alarm until the result and the Retry button reach the chat', async () => {
		const h = setup();
		await h.coordinator.accept(h.event());
		h.world.telegramOutage = 'network';
		await h.alarm();
		// Попытка уже завершена, но карточка в чате осталась со старым текстом: повтор запланирован на alarm.
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', cardStatus: 'sent', cardRetryAt: NOW + 5_000, cardEditFailures: 1 });
		expect(h.world.cardTexts()[0]).toContain('Проверяем переход в Jira');
		expect(await h.alarm()).toBe(true);
		h.advance(5_000);
		h.world.telegramOutage = null;
		await h.alarm();
		expect((await h.status()).attempt).toMatchObject({ cardStatus: 'sent', cardRetryAt: null, cardEditFailures: 0 });
		expect(h.world.cardTexts()[0]).toContain('Остановлено до слияний');
		expect(h.world.messages[0]!.reply_markup?.inline_keyboard.flat().map((button) => button.text)).toEqual(['Retry']);
		expect(await h.alarm()).toBe(false);
		expect(h.world.messages).toHaveLength(1);
	});

	it('bounds the retried final edit and then marks the card undelivered', async () => {
		const h = setup();
		await h.coordinator.accept(h.event());
		h.world.telegramOutage = 'network';
		await h.alarm();
		for (const delay of [5_000, 30_000, 120_000]) {
			h.advance(delay);
			await h.alarm();
		}
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', cardStatus: 'failed', cardRetryAt: null, cardEditFailures: 3 });
		expect(h.world.callsTo('editMessageText')).toHaveLength(4);
		expect(await h.alarm()).toBe(false);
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

	it('reconciles an outstanding intent when disabled and withholds the remaining PUT', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.mergeQueue = ['network_after_merge', 'ok'];
		h.world.onRequest = (call) => {
			if (call.path.endsWith('/pulls/12') && h.world.findPull(SOTBISRV, 12)?.merged) h.world.githubOutage = 'network';
		};
		await reachWaiting(h);
		expect((await h.status()).pulls[0]).toMatchObject({ status: 'merging' });
		h.world.githubOutage = null;
		h.world.onRequest = null;
		await runInDurableObject(h.coordinator, async (_instance, state) => {
			await new JiraMergeCoordinator(state, disabledEnv()).alarm();
		});
		expect((await h.status()).attempt).toMatchObject({ phase: 'partial', reason: 'disabled' });
		expect((await h.status()).pulls.map((pull) => [pull.status, pull.resultCode])).toEqual([
			['merged', 'confirmed_by_read'],
			['skipped', null],
		]);
		expect(h.world.mergeCalls()).toHaveLength(1);
		expect(h.world.cardTexts()[0]).toContain('Подтверждено слияний: 1 из 2');
		expect(await h.coordinator.retry({ generation: 1, messageId: h.messageId() })).toEqual({ applied: false, code: 'wrong_phase' });
	});
});
