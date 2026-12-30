import { Hono } from 'hono';
import { BuildNotificationSchema } from './domain/notification';
import type { Env } from './env';
import { hasSharedSecret } from '@bots/telegram-worker';
import { JiraTransitionEventSchema, classifyEvent } from './jira/event';
import type { AcceptResult } from './jira/coordinator';
import { getJiraMergeCoordinator, getReleaseStore } from './storage/client';
import { createBot } from './telegram/bot';
import { releaseKeyboard, renderBuildMessage } from './telegram/view';

export { JiraMergeCoordinator } from './jira/coordinator';
export { ReleaseStore } from './storage/releaseStore';

const app = new Hono<{ Bindings: Env }>();

app.get('/healthz', (c) => c.body(null, 204));

app.post('/build-notifications', async (c) => {
	if (!hasSharedSecret(c.req.header('X-Releasebot-Secret') ?? null, c.env.RELEASEBOT_SHARED_SECRET)) {
		return c.text('unauthorized', 401);
	}

	const json = await c.req.json().catch(() => null);
	const parsed = BuildNotificationSchema.safeParse(json);
	if (!parsed.success) {
		return c.text(parsed.error.message, 400);
	}

	const store = getReleaseStore(c.env);
	const releaseId = await store.create(parsed.data);

	const bot = createBot(c.env);
	await bot.api.sendMessage(c.env.TELEGRAM_CHAT_ID, renderBuildMessage(parsed.data), {
		parse_mode: 'Markdown',
		reply_markup: releaseKeyboard(releaseId),
	});

	return c.json({ release_id: releaseId }, 202);
});

app.post('/telegram/webhook', async (c) => {
	const expected = c.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
	if (expected && c.req.header('X-Telegram-Bot-Api-Secret-Token') !== expected) {
		return c.text('unauthorized', 401);
	}

	const update = await c.req.json();
	try {
		await createBot(c.env).handleUpdate(update);
	} catch (error) {
		// Never return non-2xx: Telegram retries failed webhook deliveries and would
		// re-run side-effects (e.g. duplicate workflow dispatches). Log and swallow.
		console.error('telegram webhook handler failed', { error: String(error) });
	}

	return c.body(null, 204);
});

app.post('/jira/webhook', async (c) => {
	// Выделенный секрет Jira Automation, не общий с уведомлениями о сборке; проверяется до чтения тела.
	if (!hasSharedSecret(c.req.header('X-Jira-Webhook-Secret') ?? null, c.env.JIRA_WEBHOOK_SECRET)) {
		return c.text('unauthorized', 401);
	}

	const json = await c.req.json().catch(() => null);
	const parsed = JiraTransitionEventSchema.safeParse(json);
	if (!parsed.success) {
		return c.text(parsed.error.message, 400);
	}

	// Другой проект, другой статус или переход без смены статуса не запускают попытку.
	const verdict = classifyEvent(parsed.data);
	if (verdict !== 'target') {
		return c.json({ accepted: false, reason: verdict }, 202);
	}

	let result: AcceptResult;
	try {
		result = await getJiraMergeCoordinator(c.env, parsed.data.issueId).accept(parsed.data);
	} catch (error) {
		// Не раскрывать описание ошибки: оно может содержать детали хранилища.
		console.error('jira webhook storage failed', { error: String(error) });
		return c.json({ accepted: false, reason: 'storage_unavailable' }, 503);
	}
	// Повторная доставка и выключенная интеграция — не ошибка для Jira; неверная конфигурация требует внимания.
	return c.json(result, result.reason === 'configuration' ? 503 : 202);
});

export default app;
