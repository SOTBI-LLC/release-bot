import { createTelegramBot } from '@bots/telegram-worker';
import { algorithmKey, cases, catalog, findCases, type Stage } from './catalog';
import { clarifyCase, gallery, help, menu, scrambleView, show, solution, welcome } from './views';
import { batchSize } from './scramble';

const unknown = 'Case not found. For OLL with a yellow cross, try H Shape or Sune. For PLL, try T or Ua.';
const expired = 'This button has expired. Send /start to open the menu.';

export function createBot(env: Env, onEffect?: () => void) {
	const bot = createTelegramBot(env);
	if (onEffect) {
		bot.api.config.use((next, method, payload, signal) => {
			// A missing response does not prove Telegram failed to deliver the message.
			if (method !== 'answerCallbackQuery') onEffect();
			return next(method, payload, signal);
		});
	}
	const personal = bot.chatType('private');
	const favorites = (userId: number) => env.FAVORITES.getByName(String(userId));
	const personalGallery = async (userId: number, stage: Stage, page: number) => {
		const ids = catalog[stage][page].map((item) => item.id);
		return gallery(stage, page, await favorites(userId).getFavorites(ids));
	};

	personal.on('message:text', async (ctx) => {
		const input = ctx.message.text.trim().replace(/^\/(\w+)@\w+\b/, '/$1');
		const options = { parse_mode: 'HTML' as const, reply_markup: menu() };
		if (/^\/start(?:\s|$)/i.test(input)) return ctx.reply(welcome, options);
		if (/^\/help$/i.test(input)) return ctx.reply(help, options);
		const command = /^\/scramble(?:\s+(.+))?$/i.exec(input);
		if (command) {
			const size = batchSize(command[1] ?? '1');
			if (!size) return ctx.reply('Use /scramble, /scramble 5, or /scramble 12.', options);
			const view = scrambleView(size);
			return ctx.reply(view.text, view.options);
		}

		const prefix = /^\/?(oll|pll)\s*/i.exec(input);
		const label = prefix?.[1].toUpperCase();
		const stage = label === 'OLL' || label === 'PLL' ? label : undefined;
		const query = input.slice(prefix?.[0].length ?? 0);
		if (stage && !query) return show(ctx, await personalGallery(ctx.from.id, stage, 0));
		const matches = findCases(query, stage);
		if (!matches.length) return ctx.reply(unknown, options);
		const store = favorites(ctx.from.id);
		if (matches.length > 1) {
			const choices = await store.getFavorites(matches.map((item) => item.id));
			return show(ctx, clarifyCase(matches, choices));
		}
		const [item] = matches;
		const favorite = await store.getFavorite(item.id);
		await show(ctx, solution(item, favorite));
	});

	personal.on('callback_query:data', async (ctx) => {
		// Telegram can expire a tap independently of the message it belongs to.
		const answer = (text?: string) => ctx.answerCallbackQuery(text).catch(() => {
			console.warn({ event: 'callback_ack_failed', update: ctx.update.update_id });
		});
		const data = ctx.callbackQuery.data;
		const [action, id, value, extra] = data.split(':');
		if (extra !== undefined) return answer(expired);

		if (data === 'menu' || data === 'menu:open') {
			await answer();
			const options = { parse_mode: 'HTML' as const, reply_markup: menu() };
			return id === 'open' ? ctx.reply(welcome, options) : ctx.editMessageText(welcome, options);
		}
		if (action === 'scramble' && value === undefined) {
			const size = id === 'open' ? 1 : batchSize(id);
			if (!size) return answer(expired);
			await answer();
			const view = scrambleView(size);
			return id === 'open' ? ctx.reply(view.text, view.options) : ctx.editMessageText(view.text, view.options);
		}

		if (action === 'page' && (id === 'OLL' || id === 'PLL')) {
			const page = Number(value);
			if (String(page) !== value || !catalog[id][page]) return answer(expired);
			await answer();
			return show(ctx, await personalGallery(ctx.from.id, id, page));
		}

		const item = cases.find((entry) => entry.id === id);
		if (!item) return answer(expired);
		if (action === 'case' || action === 'edit') {
			if (value !== undefined) return answer(expired);
			await answer();
			return show(ctx, solution(item, await favorites(ctx.from.id).getFavorite(id), action === 'edit'));
		}

		if (action !== 'set' && action !== 'clear') return answer(expired);
		const algorithm = item.algorithms.find(({ moves }) => moves === value || algorithmKey(moves) === value);
		if (!algorithm) return answer(expired);
		const result = await favorites(ctx.from.id).changeFavorite(id, action, algorithm.moves, ctx.update.update_id);
		onEffect?.();
		if (result.status === 'duplicate') return answer();
		const notice = { saved: '⭐ Favorite saved', cleared: 'Showing all algorithms', stale: 'Your favorite has already changed' };
		await answer(notice[result.status]);
		return show(ctx, solution(item, result.favorite));
	});

	return bot;
}
