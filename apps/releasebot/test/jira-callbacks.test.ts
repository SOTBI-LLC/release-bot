import { runDurableObjectAlarm } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getJiraMergeCoordinator } from '../src/storage/client';
import { callbackData } from '../src/jira/card';
import { transitionEvent } from './jira-history';
import { NOW, SHA_TT, TIMETABLE, World, nextIssueId, readyTwoPulls } from './jira-world';

const ALLOWED = 393285252;
const CHAT = '-1001853482448';

function update(data: string, options: { from?: number; chat?: string; messageId?: number } = {}) {
	return {
		update_id: 1,
		callback_query: { id: 777, from: { id: options.from ?? ALLOWED, is_bot: false, first_name: 'Operator' }, message: { message_id: options.messageId ?? 500, chat: { id: options.chat ?? CHAT } }, data },
	};
}

const press = (data: string, options?: Parameters<typeof update>[1]) =>
	exports.default.fetch('https://example.com/telegram/webhook', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' },
		body: JSON.stringify(update(data, options)),
	});

function setup() {
	const issueId = nextIssueId();
	const world = new World().useFirstEntryHistory();
	world.issue.id = issueId;
	vi.spyOn(Date, 'now').mockReturnValue(NOW);
	vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
	const coordinator = getJiraMergeCoordinator(env, issueId);
	return { world, issueId, coordinator, event: () => transitionEvent({ issueId }), status: () => coordinator.status(), answers: () => world.callsTo('answerCallbackQuery').map((call) => call.body as { text?: string; show_alert?: boolean }) };
}

afterEach(() => vi.restoreAllMocks());

describe('Cancel and Retry buttons', () => {
	it('ignore strangers and foreign chats without changing the attempt', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
		await h.coordinator.accept(h.event());
		await runDurableObjectAlarm(h.coordinator);
		const data = callbackData('cancel', h.issueId, 1);
		expect((await press(data, { from: 999 })).status).toBe(204);
		expect((await press(data, { chat: '-1' })).status).toBe(204);
		expect((await press('jm:retry:x:1')).status).toBe(204);
		expect(h.answers().map((answer) => answer.text)).toEqual(['You are not allowed to release this service', 'This chat cannot manage merges', 'Bad callback data']);
		expect(h.answers().every((answer) => answer.show_alert === true)).toBe(true);
		expect((await h.status()).attempt).toMatchObject({ generation: 1, phase: 'waiting' });
	});

	it('cancel the waiting attempt from its own card', async () => {
		const h = setup();
		readyTwoPulls(h.world);
		h.world.setChecks(TIMETABLE, SHA_TT, [['CI / build', 'in_progress']]);
		await h.coordinator.accept(h.event());
		await runDurableObjectAlarm(h.coordinator);
		expect((await press(callbackData('cancel', h.issueId, 1))).status).toBe(204);
		expect(h.answers().at(-1)).toMatchObject({ text: 'Ожидание отменено', show_alert: false });
		expect((await h.status()).attempt).toMatchObject({ phase: 'cancelled', reason: 'user' });
		expect(h.world.cardTexts()[0]).toContain('⏹ Ожидание отменено');
		expect(h.world.mergeCalls()).toHaveLength(0);
	});

	it('start a new attempt by Retry and refuse the pressed button of the old one', async () => {
		const h = setup();
		await h.coordinator.accept(h.event());
		await runDurableObjectAlarm(h.coordinator);
		expect((await h.status()).attempt).toMatchObject({ phase: 'blocked', reason: 'no_pulls' });
		readyTwoPulls(h.world);
		expect((await press(callbackData('retry', h.issueId, 1))).status).toBe(204);
		expect(h.answers().at(-1)).toMatchObject({ text: 'Запущена новая попытка', show_alert: false });
		expect((await h.status()).attempt).toMatchObject({ generation: 2, phase: 'verifying' });
		expect((await press(callbackData('retry', h.issueId, 1))).status).toBe(204);
		expect(h.answers().at(-1)).toMatchObject({ text: 'Кнопка относится к старой попытке', show_alert: true });
		expect((await h.status()).generation).toBe(2);
		await runDurableObjectAlarm(h.coordinator);
		expect((await h.status()).attempt).toMatchObject({ generation: 2, phase: 'succeeded' });
		expect(h.world.messages).toHaveLength(2);
		expect(h.world.cardTexts()[0]).toContain('Остановлено до слияний');
		expect(h.world.mergeCalls()).toHaveLength(2);
	});
});
