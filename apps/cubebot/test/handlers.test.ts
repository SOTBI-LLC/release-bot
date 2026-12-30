import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { createBot } from '../src/bot';
import { gallery } from '../src/views';
import images from '../dist/diagrams.json';

afterEach(() => vi.restoreAllMocks());

describe('cubebot', () => {
	it('returns 204 for healthz', async () => {
		const response = await exports.default.fetch('https://example.com/healthz');
		expect(response.status).toBe(204);
	});

	it('rejects webhooks without the bot\'s secret', async () => {
		const response = await exports.default.fetch('https://example.com/telegram/webhook', {
			method: 'POST', body: JSON.stringify({ update_id: 1 }),
		});
		expect(response.status).toBe(401);
	});

	it('accepts an authenticated update', async () => {
		const response = await exports.default.fetch('https://example.com/telegram/webhook', {
			method: 'POST',
			headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' },
			body: JSON.stringify({ update_id: 1 }),
		});
		expect(response.status).toBe(204);
	});

	it('rejects invalid JSON even with the webhook secret', async () => {
		const response = await exports.default.fetch('https://example.com/telegram/webhook', {
			method: 'POST',
			headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' },
			body: '{',
		});
		expect(response.status).toBe(400);
	});
});

function message(id: number, text: string) {
	return {
		message_id: 7, date: 100, text,
		chat: { id, type: 'private' as const, first_name: 'User' },
		from: { id, is_bot: false, first_name: 'User' },
	};
}

// Start a new bot per update like the Worker, without making network requests.
let updateId = 1000;
async function telegramCalls(id: number, input: string, callback: boolean) {
	const bot = createBot(env);
	const calls: Buffer[] = [];
	const msg = message(id, input);
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		const method = String(url).split('/').pop();
		const body = Buffer.from(await new Response(init?.body).arrayBuffer());
		calls.push(Buffer.concat([Buffer.from(method + ' '), body]));
		return Response.json({ ok: true, result: method === 'answerCallbackQuery' ? true : msg });
	});
	if (callback) {
		await bot.handleUpdate({
			update_id: ++updateId,
			callback_query: { id: 'button', chat_instance: 'private', from: msg.from, message: msg, data: input },
		});
		expect(calls[0].toString()).toMatch(/^answerCallbackQuery /);
	} else {
		await bot.handleUpdate({ update_id: 1, message: msg });
	}
	return calls;
}

async function interact(id: number, input: string, callback = false) {
	return (await telegramCalls(id, input, callback)).join('\n');
}

describe('private Telegram chat', () => {
	it('opens the 3×3 generator from the menu and galleries and returns to the menu', async () => {
		expect(await interact(110, '/start')).toContain('scramble:1');
		for (const command of ['/oll', '/pll']) expect(await interact(110, command)).toContain('scramble:open');
		expect(await interact(110, 'scramble:open', true)).toContain('sendMessage ');
		const fromPhoto = await interact(110, 'menu:open', true);
		expect(fromPhoto).toContain('sendMessage ');
		expect(fromPhoto).toContain('page:OLL:0');
		expect(await interact(110, 'menu', true)).toContain('editMessageText ');
		expect(await interact(110, 'scramble:99', true)).toContain('This button has expired');
		expect(await interact(110, '/scramble 99')).toContain('/scramble 12');
	});

	it.each([1, 5, 12])('generates and copies %i training scrambles, then refreshes in place', async (size) => {
		const command = size === 1 ? '/scramble' : '/scramble@cubebot ' + size;
		const first = await interact(111, command);
		const next = (await telegramCalls(111, 'scramble:' + size, true)).at(-1)!.toString();
		expect(first).toMatch(/^sendMessage /);
		expect(next).toMatch(/^editMessageText /);
		const sequences = (response: string) => {
			const { text, reply_markup } = JSON.parse(response.slice(response.indexOf(' ') + 1));
			const lines = Array.from(String(text).matchAll(/<code>(.*?)<\/code>/g), (match) => match[1]);
			expect(lines).toHaveLength(size);
			expect(new Set(lines).size).toBe(size);
			for (const line of lines) {
				const moves = line.split(' ');
				expect(moves).toHaveLength(20);
				expect(moves.every((move) => /^[RLUDFB]['2]?$/.test(move))).toBe(true);
				const axes = moves.map((move) => Math.floor('RLUDFB'.indexOf(move[0]) / 2));
				expect(axes.every((axis, i) => axis !== axes[i - 1])).toBe(true);
			}
			const chunks: string[] = [];
			for (const button of reply_markup.inline_keyboard.flat()) {
				if (button.copy_text) chunks.push(button.copy_text.text);
			}
			expect(chunks.every((chunk) => chunk.length <= 256)).toBe(true);
			expect(chunks.join('\n')).toBe(lines.join('\n'));
			expect(reply_markup.inline_keyboard[1][0].callback_data).toBe('scramble:' + size);
			expect(reply_markup.inline_keyboard.at(-1)).toMatchObject([
				{ callback_data: 'page:OLL:0' }, { text: 'Menu', callback_data: 'menu' }, { callback_data: 'page:PLL:0' },
			]);
			return lines;
		};
		expect(sequences(next)).not.toEqual(sequences(first));
	});

	it('accepts commands, direct aliases and case-insensitive names', async () => {
		for (const input of ['27', 'sUNe', 'oll 27', '/OLL 27']) expect(await interact(100, input)).toContain('OLL Sune');
		for (const input of ['H Shape', '/oll h shape', 'OLL 21']) expect(await interact(100, input)).toContain('OLL H Shape');
		for (const input of ['T', 't-perm', 'pll t', '/pll T']) expect(await interact(100, input)).toContain('PLL T');
		expect(await interact(100, '/start')).toContain('page:OLL:0');
		expect(await interact(100, '/help')).toContain('90°');
		for (const input of ['OLL 58', 'PLL 27', 'OLL J', 'PLL X', '0', '-1', '2 7', 'unknown', '/pll -', '/pll perm']) {
			expect(await interact(100, input)).toContain('Case not found');
		}
	});

	it.each([
		['/oll h', 'OLL H Shape'], ['/OLL@cubebot H sh', 'OLL H Shape'], ['OLL T', 'OLL T Shape'],
		['/oll a', 'OLL Anti-Sune'], ['/oll pi', 'OLL Pi Shape'], ['/oll s', 'OLL Sune'],
		['H', 'PLL H'], ['/pll h', 'PLL H'], ['/pll JA', 'PLL Ja'], ['jb-perm', 'PLL Jb'],
	])('opens the best match for %s directly', async (input, expected) => {
		const result = await interact(112, input);
		expect(result).toContain(`<b>${expected}</b>`);
		expect(result).not.toContain('case:');
	});

	it.each([
		['/pll j', ['Ja', 'Jb']], ['/PLL G', ['Ga', 'Gb', 'Gc', 'Gd']],
		['/pll a', ['Aa', 'Ab']], ['U-perm', ['Ua', 'Ub']], ['a', ['26', 'Aa', 'Ab']],
	] as const)('asks for a choice among only the matching diagrams for %s', async (input, ids) => {
		const result = await interact(113, input);
		expect(result).toContain('sendPhoto ');
		expect(result).toContain('Which case did you mean?');
		expect([...result.matchAll(/"callback_data":"case:([^"]+)"/g)].map((match) => match[1])).toEqual(ids);
		expect(result).not.toContain('<code>');
	});

	it('navigates the gallery and returns to the same page by editing the message', async () => {
		expect(await interact(101, '/oll')).toContain('OLL · Corner Orientation');
		expect(await interact(101, '/pll')).toContain('PLL · 1/4');
		const page = await interact(101, 'page:OLL:0', true);
		expect(page).toContain('editMessageMedia');
		expect(page).toContain('case:27');
		expect(page).not.toContain('Next →');
		expect(page).toContain('page:PLL:0');
		expect(await interact(101, 'case:27', true)).toContain('page:OLL:0');
		expect(await interact(101, 'page:PLL:1', true)).toContain('page:PLL:2');
		for (const input of ['20', 'OLL 28', '/oll 57', 'Runway']) {
			expect(await interact(101, input)).toContain('Case not found');
		}
		expect(await interact(101, 'case:57', true)).toContain('This button has expired');
	});

	it.each([
		['OLL', '24', "r U R' U' r' F R F'"],
		['PLL', 'Ua', "M2 U M' U2 M U M2"],
	] as const)('personalizes %s both by command and on return from the card', async (stage, id, moves) => {
		const command = '/' + stage.toLowerCase();
		const page = `page:${stage}:0`;
		const standard = Buffer.from(images[`${stage}:0`], 'base64');
		const rotated = gallery(stage, 0, { [id]: moves }).image;
		if (typeof rotated === 'string') throw new Error('Expected a rotated grip');
		await interact(108, `set:${id}:${moves}`, true);
		expect((await telegramCalls(108, page, true)).at(-1)!.includes(rotated)).toBe(true);
		expect((await telegramCalls(108, command, false))[0].includes(rotated)).toBe(true);
		expect((await telegramCalls(109, command, false))[0].includes(standard)).toBe(true);
		await interact(108, `clear:${id}:${moves}`, true);
		expect((await telegramCalls(108, page, true)).at(-1)!.includes(standard)).toBe(true);
	});

	it('shows every formula, saves the fourth, switches and restores the full list', async () => {
		const first = "(R U R' U) (R U2 R')";
		const fourth = "(L U L' U) (L U2 L')";
		const fourthKey = "LUL'ULU2L'";
		const initial = await interact(102, 'Sune');
		expect(initial).toContain('<code>' + first + '</code>');
		expect(initial).toContain("<code>y (L' U2 L U) (L' U L)</code>");
		expect(initial).toContain("<code>y' (R' U2 R U) (R' U R)</code>");
		expect(initial).toContain('<code>y2 ' + fourth + '</code>');
		expect(initial).toContain('set:27:' + fourthKey);
		const saved = await interact(102, 'set:27:' + fourthKey, true);
		expect(saved).toContain('editMessageMedia');
		expect(saved).toContain('⭐ Favorite saved');
		expect(saved).toContain('⭐ Favorite algorithm');
		expect(saved).toContain('<code>' + fourth + '</code>');
		expect(saved).not.toContain(first);
		for (const response of [await interact(102, '/oll 27'), await interact(102, 'case:27', true)]) {
			expect(response).toContain('<code>' + fourth + '</code>');
			expect(response.match(/<code>/g)).toHaveLength(1);
			expect(response).toContain('edit:27');
			expect(response).not.toContain(first);
		}
		expect(await interact(103, '27')).toContain(first);
		expect(await interact(102, 'PLL T')).toContain('set:T:');
		const edit = await interact(102, 'edit:27', true);
		expect(edit).toContain('clear:27:' + fourthKey);
		expect(edit.match(/<code>/g)).toHaveLength(4);
		await interact(102, "set:27:R U R' U R U2 R'", true);
		expect(await interact(102, 'clear:27:' + fourthKey, true)).toContain('Your favorite has already changed');
		expect(await interact(102, '27')).not.toContain(fourth);
		expect(await interact(102, "clear:27:R U R' U R U2 R'", true)).toContain('Showing all algorithms');
		expect((await interact(102, '27')).match(/<code>/g)).toHaveLength(4);
	});

	it('keeps PLL choices separate from OLL and finds them again by letter code', async () => {
		const preferred = "M2 U M U2 M' U M2";
		await interact(107, 'set:Ua:' + preferred, true);
		expect(await interact(107, '/pll u')).toContain('case:Ub');
		expect(await interact(107, 'case:Ua', true)).toContain('edit:Ua');
		const card = await interact(107, '/pll ua');
		expect(card).toContain('edit:Ua');
		expect(card).toContain("(M2 U M) U2 (M' U M2)");
		expect(card).not.toContain('set:Ua:');
		expect(await interact(107, 'OLL 27')).toContain('set:27:');
	});

	it('rejects obsolete buttons and formulas outside the catalog', async () => {
		for (const input of ['set:T:invalid', 'case:99', 'page:PLL:4', 'clear:27:anything', 'case:27::extra',
			'case:27:extra', 'edit:27:', 'page:PLL:01', 'menu:open:', 'scramble:5:extra']) {
			expect(await interact(104, input, true)).toContain('This button has expired');
		}
		expect(await env.FAVORITES.getByName('104').getFavorite('T')).toBeUndefined();
	});

	it('ignores group messages', async () => {
		const bot = createBot(env);
		const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected Telegram request'));
		await bot.handleUpdate({
			update_id: 1,
			message: { ...message(105, '/oll 27'), chat: { id: -42, type: 'group', title: 'group' } },
		});
		expect(request).not.toHaveBeenCalled();
	});

	it('uploads a real PNG as multipart data through grammY', async () => {
		const uploads: Response[] = [];
		const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			uploads.push(new Response(init?.body, { headers: init?.headers }));
			return Response.json({ ok: true, result: message(106, '') });
		});
		await createBot(env).handleUpdate({ update_id: 1, message: message(106, 'PLL T') });
		expect(post.mock.calls[0][0]).toMatch(/\/sendPhoto$/);
		const data = Buffer.from(await uploads[0].arrayBuffer());
		const form = await new Response(data, { headers: uploads[0].headers }).formData();
		const attachment = String(form.get('photo')).replace('attach://', '');
		expect(form.has(attachment)).toBe(true);
		expect(data.includes(Buffer.from(images.T, 'base64'))).toBe(true);
		expect(form.get('caption')).toContain('PLL T');
	});
});

describe('favorite delivery through the webhook', () => {
	let msg: ReturnType<typeof message>;
	beforeEach(() => { msg = message(++updateId, 'Sune'); });
	const first = "R U R' U R U2 R'";
	const fourth = "L U L' U L U2 L'";
	const store = () => env.FAVORITES.getByName(String(msg.from.id));
	function press(update_id: number, data: string, bindings = env) {
		const callback_query = { id: String(update_id), chat_instance: 'private', from: msg.from, message: msg, data };
		return app.request('/telegram/webhook', {
			method: 'POST',
			headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret' },
			body: JSON.stringify({ update_id, callback_query }),
		}, bindings);
	}

	function telegram(fail?: string, description?: string) {
		const methods: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			const method = String(url).split('/').pop()!;
			methods.push(method);
			await new Response(init?.body).arrayBuffer();
			if (method === fail) {
				if (!description) throw new Error('network failure with private details');
				return Response.json({ ok: false, error_code: 400, description });
			}
			return Response.json({ ok: true, result: method === 'answerCallbackQuery' ? true : msg });
		});
		return methods;
	}

	it('still displays the saved algorithm if the acknowledgement expires', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const methods = telegram('answerCallbackQuery', 'query is too old');
		expect((await press(1, "set:27:LUL'ULU2L'")).status).toBe(204);
		expect(methods).toEqual(['answerCallbackQuery', 'editMessageMedia']);
		expect(await store().getFavorite('27')).toBe(fourth);
	});

	it.each(["message can't be edited", 'message to edit not found'])('replaces the photo once on %s', async (reason) => {
		const methods = telegram('editMessageMedia', 'Bad Request: ' + reason);
		expect((await press(1, 'set:27:' + first)).status).toBe(204);
		expect((await press(1, 'set:27:' + first)).status).toBe(204);
		expect(methods.filter((m) => m !== 'answerCallbackQuery')).toEqual(['editMessageMedia', 'sendPhoto']);
		expect(await store().getFavorite('27')).toBe(first);
	});

	it.each(['case:27', 'set:27:' + first])('does not repeat uncertain delivery or log the payload for %s', async (data) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const methods = telegram('editMessageMedia');
		expect((await press(1, data)).status).toBe(204);
		expect(methods).toEqual(['answerCallbackQuery', 'editMessageMedia']);
		expect(await store().getFavorite('27')).toBe(data.startsWith('set:') ? first : undefined);
		expect(log).toHaveBeenCalledWith({ event: 'telegram_handler_failed', update: 1, retrySafe: false, reason: 'network' });
	});

	it('accepts lower update IDs after a long pause while keeping the previous favorite readable', async () => {
		await runInDurableObject(store(), (_instance, state) => {
			state.storage.kv.put('27', first);
			state.storage.kv.put('update:27', { id: 900, at: Date.now() - 8 * 86_400_000 });
		});
		expect(await store().getFavorite('27')).toBe(first);
		telegram();
		await press(2, 'set:27:' + fourth);
		expect(await store().getFavorite('27')).toBe(fourth);
	});

	it('does not resend a photo that Telegram reports as unchanged', async () => {
		const methods = telegram('editMessageMedia', 'Bad Request: message is not modified');
		expect((await press(1, 'case:27')).status).toBe(204);
		expect(methods).toEqual(['answerCallbackQuery', 'editMessageMedia']);
	});

	it('requests redelivery if the favorites lookup failed before sending', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const methods = telegram();
		const unavailable = { ...env, FAVORITES: { getByName() { throw new Error('unavailable'); } } } as unknown as Env;
		expect((await press(1, 'case:27', unavailable)).status).toBe(503);
		expect(methods).toEqual(['answerCallbackQuery']);
		expect(log).toHaveBeenCalledWith({ event: 'telegram_handler_failed', update: 1, retrySafe: true, reason: 'internal' });
	});

	it('ignores old deliveries after replacement and removal but accepts a fresh tap', async () => {
		telegram();
		await press(10, 'set:27:' + first);
		await press(12, 'set:27:' + fourth);
		await press(10, 'set:27:' + first);
		await press(11, 'clear:27:' + fourth);
		expect(await store().getFavorite('27')).toBe(fourth);
		await press(13, 'clear:27:' + fourth);
		await press(12, 'set:27:' + fourth);
		expect(await store().getFavorite('27')).toBeUndefined();
		await press(14, 'set:27:' + first);
		expect(await store().getFavorite('27')).toBe(first);
	});
});
