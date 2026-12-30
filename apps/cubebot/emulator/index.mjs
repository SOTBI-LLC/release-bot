import { createBot } from '../src/bot';
import html from './chat.html';
export { Favorites } from '../src/favorites';

const me = { id: 123456, is_bot: true, first_name: 'Cubebot', username: 'cubebot_test_bot' };

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return new Response(null, { status: 403 });
		if (url.pathname === '/') return new Response(html, { headers: { 'content-type': 'text/html;charset=utf-8' } });
		if (url.pathname !== '/update' || request.method !== 'POST' || request.headers.get('origin') !== url.origin) {
			return new Response(null, { status: 403 });
		}

		const { user, text, data } = await request.json();
		if (![1, 2].includes(user) || typeof (data ?? text) !== 'string') return new Response(null, { status: 400 });
		const from = { id: user, is_bot: false, first_name: 'User' };
		const message = {
			message_id: 1, date: Math.floor(Date.now() / 1000), from: data ? me : from,
			chat: { id: user, type: 'private', first_name: 'User' }, text: text ?? '',
		};
		const bot = createBot({
			FAVORITES: env.FAVORITES,
			TELEGRAM_BOT_TOKEN: '123456:local-only',
			TELEGRAM_BOT_INFO: JSON.stringify(me),
		});
		const result = {};
		// Never forward calls to Telegram. Capture the actual grammY payload for the browser.
		bot.api.config.use(async (_next, method, payload) => {
			if (method === 'answerCallbackQuery') {
				result.notice = payload.text;
				return { ok: true, result: true };
			}
			if (!['sendMessage', 'editMessageText', 'sendPhoto', 'editMessageMedia'].includes(method)) throw new Error(method);
			const photo = payload.media?.media ?? payload.photo;
			if (photo) result.image = Buffer.from(await photo.toRaw()).toString('base64');
			result.body = payload.media?.caption ?? payload.caption ?? payload.text;
			result.buttons = payload.reply_markup?.inline_keyboard;
			result.edit = method === 'editMessageMedia' || method === 'editMessageText';
			return { ok: true, result: message };
		});
		if (data) {
			const update_id = Date.now();
			await bot.handleUpdate({ update_id, callback_query: { id: String(update_id), chat_instance: 'local', from, message, data } });
		} else {
			await bot.handleUpdate({ update_id: 1, message });
		}
		return Response.json(result);
	},
};
