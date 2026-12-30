import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import { align, destinations, diagram } from '../scripts/cube';
import { algorithmKey, cases, catalog, findCases } from '../src/catalog';
import { gallery, help, menu, scrambleView, solution, welcome } from '../src/views';
import { batchSizes } from '../src/scramble';
import images from '../dist/diagrams.json';
import tiles from '../dist/tiles.json';

function lookup(input: string) {
	const matches = findCases(input);
	expect(matches).toHaveLength(1);
	return matches[0];
}

// A case stays the same under U turns. OLL ignores side colors, PLL ignores
// the starting side color (a final U turn may still be needed).
function signature(pattern: string) {
	const variants = [];
	for (let i = 0; i < 4; i++) {
		if (pattern.startsWith('UUUUUUUUU')) {
			const ring = pattern.slice(9);
			const offset = 'BRFL'.indexOf(ring[0]);
			variants.push([...ring].map((c) => ('BRFL'.indexOf(c) - offset + 4) % 4).join(''));
		} else {
			variants.push(pattern.replace(/[^U]/g, '.'));
		}
		const rotated = [6, 3, 0, 7, 4, 1, 8, 5, 2].map((n) => pattern[n]).join('');
		pattern = rotated + pattern.slice(-3) + pattern.slice(9, 18);
	}
	return variants.sort()[0];
}

describe('cube catalog', () => {
	it('offers only OLL cases with all four top edges oriented, and all 21 PLL names', () => {
		const ids = (stage: 'OLL' | 'PLL') => catalog[stage].flat().map((item) => item.id).sort();
		expect(ids('OLL')).toEqual('21 22 23 24 25 26 27'.split(' '));
		for (const item of catalog.OLL.flat()) {
			for (const { moves } of item.algorithms) {
				const pattern = diagram(moves);
				expect([1, 3, 5, 7].every((i) => pattern[i] === 'U')).toBe(true);
			}
		}
		expect(ids('PLL')).toEqual('Aa Ab E F Ga Gb Gc Gd H Ja Jb Na Nb Ra Rb T Ua Ub V Y Z'.split(' '));
	});

	it('keeps every case distinct, all its algorithms equivalent and the lower layers solved', () => {
		const seen = new Set<string>();
		for (const item of cases) {
			const patterns = item.algorithms.map(({ moves }) => diagram(moves));
			expect(item.algorithms.length).toBeGreaterThanOrEqual(2);
			expect(new Set(item.algorithms.map(({ moves }) => algorithmKey(moves))).size).toBe(item.algorithms.length);
			for (const pattern of patterns) {
				expect(pattern.startsWith('UUUUUUUUU')).toBe(item.stage === 'PLL');
				expect(pattern.match(/U/g)).toHaveLength(9);
				expect(pattern).not.toBe('UUUUUUUUUBBBRRRFFFLLL');
			}
			const first = signature(patterns[0]);
			expect(new Set(patterns.map(signature)).size, item.id).toBe(1);
			expect(seen.has(first), item.id).toBe(false);
			seen.add(first);
			expect(lookup(item.name)).toBe(item);
		}
	});

	it('uses OLL names on buttons and cards while preserving numeric links and favorites', () => {
		const names = ['H Shape', 'Pi Shape', 'U Shape', 'T Shape', 'L Shape', 'Anti-Sune', 'Sune'];
		const buttons = gallery('OLL', 0).keyboard.inline_keyboard.slice(0, 2).flat();
		expect(buttons).toHaveLength(names.length);
		for (const [i, name] of names.entries()) {
			const id = String(21 + i);
			const item = lookup(id);
			expect(lookup(name)).toBe(item);
			expect(buttons[i]).toMatchObject({ text: name, callback_data: 'case:' + id });
			const favorite = item.algorithms[1].moves;
			for (const view of [solution(item), solution(item, favorite), solution(item, favorite, true)]) {
				expect(view.caption.split('\n')[0]).toBe(`<b>OLL ${name}</b>`);
			}
		}
	});

	it('places Sune and T stickers in the right starting grip, front at the bottom', () => {
		expect(diagram("R U R' U R U2 R'").replace(/[^U]/g, '.')).toBe('.U.UUUUU.U..U..U.....');
		expect(diagram(lookup('T').algorithms[0].moves)).toBe('UUUUUUUUUBBRFLBRFFLRL');
	});

	it('lists every algorithm in one caption until a favorite is chosen, and again when editing', () => {
		const formulas = (view: ReturnType<typeof solution>) =>
			[...view.caption.matchAll(/<code>([^<]+)<\/code>/g)].map((match) => match[1]);
		for (const item of cases) {
			const initial = solution(item);
			const displayed = formulas(initial);
			expect(displayed).toHaveLength(item.algorithms.length);
			const plain = displayed.map((moves) =>
				moves.replace(/\(([^()]+)\)(\d*)/g, (_, group, count) => Array(Number(count || 1)).fill(group).join(' ')),
			);
			expect(plain).toEqual(align(item.id, item.algorithms.map(({ moves }) => moves)).formulas);
			for (const moves of displayed) {
				expect(moves).not.toMatch(/(\([^()]+\)) \1/);
				expect(moves).toMatch(/\([^()]+\)/);
				expect(moves.replace(/\([^()]+\)/g, '')).not.toMatch(/[()]/);
			}
			const patterns = plain.map((moves) => {
				const pattern = diagram(moves);
				return item.stage === 'PLL' ? pattern : pattern.replace(/[^U]/g, '.');
			});
			expect(new Set(patterns).size, item.id).toBe(1);
			expect(signature(diagram(plain[0]))).toBe(signature(diagram(item.algorithms[0].moves)));
			if (item.id === 'Ja') expect(destinations(patterns[0])).toEqual([6, 1, 2, 3, 4, 7, 0, 5]);
			const buttons = initial.keyboard.inline_keyboard.flat().filter((button) => button.text.startsWith('⭐'));
			expect(buttons).toHaveLength(item.algorithms.length);
			for (const [i, { moves }] of item.algorithms.entries()) {
				expect(buttons[i]).toMatchObject({ text: '⭐ ' + (i + 1), callback_data: `set:${item.id}:${algorithmKey(moves)}` });
				const saved = solution(item, moves);
				const rotation = displayed[i].split(' ')[0];
				const rotated = ['y', "y'", 'y2'].includes(rotation);
				expect(saved.image).toBe(rotated ? item.id + ':' + rotation : initial.image);
				expect(formulas(saved)).toEqual([rotated ? displayed[i].slice(rotation.length + 1) : displayed[i]]);
				expect(solution(item, moves, true).image).toBe(initial.image);
				expect(formulas(solution(item, moves, true))).toEqual(displayed);
			}
		}
	});

	it('uses the preferred OLL 24 grip and preserves the x rotation for PLL Ja', () => {
		const oll = lookup('24');
		const second = solution(oll, oll.algorithms[1].moves);
		expect(second.caption).toContain("<code>(r U R' U') (r' F R F')</code>");
		expect(images["24:y'"]).not.toBe(images['24']);
		const ja = lookup('Ja');
		expect(solution(ja, ja.algorithms[0].moves).caption).toContain('<code>x R2');
		expect(images['Ja:y2']).not.toBe(images.Ja);
	});

	it('keeps the favorite with its moves when the catalog changes', () => {
		const item = lookup('24');
		const favorite = item.algorithms[1].moves;
		const original = solution(item, favorite);
		const reordered = { ...item, algorithms: item.algorithms.toReversed() };
		expect(solution(reordered, favorite)).toEqual(original);
		const removed = { ...item, algorithms: item.algorithms.filter(({ moves }) => moves !== favorite) };
		expect(solution(removed, favorite)).toEqual(solution(removed));
	});

	it('counts consecutive groups and preserves intervening moves', () => {
		expect(solution(lookup('23')).caption).toContain("y2 (R U R' U')3 (R' F R F')3");
		expect(solution(lookup('24')).caption).toContain("y' (R' F R F')3 (R U R' U')3");
		const item = lookup('21');
		expect(solution(item).caption).toContain("y F (R U R' U')3 F'");
		expect(solution(item, item.algorithms[2].moves).caption).toContain("<code>F (R U R' U')3 F'</code>");
		expect(solution(lookup('22')).caption).toContain("(R2 U')2");
		expect(solution(lookup('Na')).caption).toContain("(r' D r U2)4");
		expect(solution(lookup('H')).caption).toContain('(M2 U M2) U2 (M2 U M2)');
	});

	it('matches the selected cards pixel for pixel, including PLL arrows and the centered OLL row', () => {
		const pixels: Record<string, string> = tiles;
		for (const stage of ['OLL', 'PLL'] as const) {
			for (const [page, items] of catalog[stage].entries()) {
				const choices: Record<string, string> = {};
				for (const item of items) {
					const rotated = item.algorithms.find(({ grip }) => grip.image !== item.id);
					if (rotated) choices[item.id] = rotated.moves;
				}
				const { image, keyboard } = gallery(stage, page, choices);
				expect(keyboard).toEqual(gallery(stage, page).keyboard);
				if (typeof image === 'string') throw new Error('Expected a personalized gallery');
				const width = image.readUInt32BE(16);
				const rows = inflateSync(image.subarray(41, 41 + image.readUInt32BE(33)));
				const columns = width / 320;
				for (const [i, item] of items.entries()) {
					const key = solution(item, choices[item.id]).image;
					const card = inflateSync(Buffer.from(pixels[key], 'base64'));
					const x = (i % columns) * 320 + (stage === 'OLL' && i >= 4 ? 160 : 0);
					const y = Math.floor(i / columns) * 360;
					const actual = Buffer.alloc(card.length);
					for (let line = 0; line < 360; line++) {
						const start = (y + line) * (1 + width * 3) + 1 + x * 3;
						rows.copy(actual, line * 960, start, start + 960);
					}
					expect(actual.equals(card), key).toBe(true);
				}
			}
		}
	});

	it('keeps three navigation buttons together under every gallery and solution', () => {
		function check(view: ReturnType<typeof gallery>, stage: 'OLL' | 'PLL', page: number) {
			expect(view.keyboard.inline_keyboard.at(-1)).toMatchObject([
				{ text: stage, callback_data: `page:${stage}:${page}` },
				{ text: 'Menu', callback_data: 'menu:open' },
				{ text: '🎲 3×3 Scramble', callback_data: 'scramble:open' },
			]);
		}
		for (const stage of ['OLL', 'PLL'] as const) {
			for (const [page, items] of catalog[stage].entries()) {
				check(gallery(stage, page), stage === 'OLL' ? 'PLL' : 'OLL', 0);
				for (const item of items) {
					check(solution(item), stage, page);
					check(solution(item, item.algorithms[0].moves), stage, page);
					check(solution(item, item.algorithms[0].moves, true), stage, page);
				}
			}
		}
	});

	it('uses the standard gallery for absent, unchanged or obsolete grips', () => {
		expect(gallery('OLL', 0, { '24': 'outdated', '27': lookup('27').algorithms[0].moves }).image).toBe('OLL:0');
	});

	it('generates each menu, full list and favorite as a PNG with Telegram-sized buttons', () => {
		const diagrams: Record<string, string> = images;
		function checkButtons(keyboard: ReturnType<typeof menu>) {
			for (const button of keyboard.inline_keyboard.flat()) {
				expect(button.text).not.toMatch(/\p{Script=Cyrillic}/u);
				if ('callback_data' in button) expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
			}
		}
		function check(view: ReturnType<typeof gallery>) {
			if (typeof view.image !== 'string') throw new Error('Expected a prebuilt diagram');
			expect(diagrams[view.image]).toMatch(/^iVBORw0KGgo/);
			expect(view.caption.length).toBeLessThanOrEqual(1024);
			expect(view.caption).not.toMatch(/\p{Script=Cyrillic}/u);
			checkButtons(view.keyboard);
		}
		checkButtons(menu());
		for (const text of [welcome, help]) expect(text).not.toMatch(/\p{Script=Cyrillic}/u);
		for (const size of batchSizes) {
			const view = scrambleView(size);
			expect(view.text).not.toMatch(/\p{Script=Cyrillic}/u);
			checkButtons(view.options.reply_markup);
		}
		for (const stage of ['OLL', 'PLL'] as const) {
			for (const index of catalog[stage].keys()) check(gallery(stage, index));
		}
		for (const item of cases) {
			check(solution(item));
			for (const { moves } of item.algorithms) {
				check(solution(item, moves));
				check(solution(item, moves, true));
			}
		}
	});
});
