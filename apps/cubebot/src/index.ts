import { hasSharedSecret } from '@bots/telegram-worker';
import { BotError, GrammyError, HttpError } from 'grammy';
import { Hono } from 'hono';
import { createBot } from './bot';

export { Favorites } from './favorites';

const app = new Hono<{ Bindings: Env }>();

app.get('/healthz', (c) => c.body(null, 204));
app.post('/telegram/webhook', async (c) => {
	if (!hasSharedSecret(c.req.header('X-Telegram-Bot-Api-Secret-Token') ?? null, c.env.TELEGRAM_WEBHOOK_SECRET_TOKEN)) {
		return c.text('unauthorized', 401);
	}

	const update = await c.req.json().catch(() => null);
	if (!Number.isSafeInteger(update?.update_id)) return c.text('invalid update', 400);
	let retrySafe = true;
	try {
		const bot = createBot(c.env, () => { retrySafe = false; });
		await bot.handleUpdate(update);
	} catch (error) {
		const cause = error instanceof BotError ? error.error : error;
		console.error({
			event: 'telegram_handler_failed', update: update.update_id, retrySafe,
			reason: cause instanceof GrammyError ? cause.error_code : cause instanceof HttpError ? 'network' : 'internal',
		});
		if (retrySafe) return c.body(null, 503);
	}
	return c.body(null, 204);
});

export default app;
