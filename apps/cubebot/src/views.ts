import { GrammyError, InlineKeyboard, InputFile, type Context } from 'grammy';
import images from '../dist/diagrams.json';
import { columnsFor } from './layout';
import { algorithmKey, catalog, type CubeCase, type Stage } from './catalog';
import { galleryImage } from './gallery-image';
import { batchSizes, scramble, type BatchSize } from './scramble';

export const welcome = [
	'<b>Cubebot · 3×3</b>',
	'Solved the first two layers? Choose a stage or enter a case name.',
	'• <b>OLL</b> — Orient the corners once you have a yellow cross. Try <code>H Shape</code> or <code>Sune</code>.',
	'• <b>PLL</b> — Move the corners and edges into place. Try <code>PLL T</code> or <code>T</code>.',
	'Each case shows all its algorithms at first. Tap a numbered ⭐ to keep just your favorite. See /help for move notation.',
	'To practice, tap 🎲 3×3 Scramble or send /scramble.',
].join('\n\n');

export const help = [
	'<b>How to read an algorithm</b>',
	"Repeat the moves in parentheses as many times as the number indicates. In <code>(R U R' U')3</code>, repeat the four moves three times. With no number, do the moves once.",
	"Look straight at the face you are turning. <code>R</code> means 90° clockwise, <code>R'</code> means 90° counterclockwise, and <code>R2</code> means 180°.",
	'<b>R</b> right · <b>L</b> left · <b>U</b> top · <b>D</b> bottom · <b>F</b> front · <b>B</b> back',
	'Lowercase letters <b>r, l, u, d, f, b</b> mean a wide turn. Turn the face and the adjacent layer together.',
	'For middle slices, turn <b>M</b> like L, <b>E</b> like D, and <b>S</b> like F. For whole-cube rotations, turn <b>x</b> like R and <b>y</b> like U.',
	'<b>Finding a case</b>',
	'You can type part of a name. /oll h opens H Shape. /pll j lets you choose between Ja and Jb.',
	'The diagrams show the cube from above. Hold it with ▼ facing you. Blue arrows show where edges move and dark red arrows show where corners move.',
	'Tap ⭐ to save a favorite for that case. Both the gallery and the case diagram will show how to hold the cube for that algorithm. Tap “Change favorite” to see all algorithms or remove your favorite.',
	'<b>Practice</b>',
	'Use /scramble for one 20-move scramble, or /scramble 5 or /scramble 12 for a set. Start each scramble with a solved cube.',
].join('\n\n');

export function menu() {
	return new InlineKeyboard().text('OLL · 7', 'page:OLL:0').text('PLL · 21', 'page:PLL:0')
		.text('🎲 3×3 Scramble', 'scramble:1');
}

function photoNavigation(keyboard: InlineKeyboard, stage: Stage, page: number) {
	keyboard.row()
		.text(stage, `page:${stage}:${page}`)
		.text('Menu', 'menu:open')
		.text('🎲 3×3 Scramble', 'scramble:open');
}

export function scrambleView(size: BatchSize) {
	const sequences = Array.from({ length: size }, scramble);
	const title = size === 1 ? '3×3 Scramble' : `3×3 Scrambles · ao${size}`;
	const text = [
		`<b>${title} · 20 moves</b>`,
		'Start with a solved cube. Keep white on top and green facing you throughout the scramble.',
		...sequences.map((moves, i) => (size === 1 ? '' : `<b>${i + 1}.</b> `) + `<code>${moves}</code>`),
	].join('\n\n');
	const keyboard = new InlineKeyboard();
	for (const count of batchSizes) {
		const label = count === 1 ? 'Single' : `${count} · ao${count}`;
		keyboard.text((count === size ? '✓ ' : '') + label, 'scramble:' + count);
	}
	keyboard.row().text(size === 1 ? '🎲 New scramble' : '🎲 New set', 'scramble:' + size).row();
	// A copy_text button holds 256 characters. Four 20-turn lines fit even with all suffixes.
	for (let i = 0; i < size; i += 4) {
		const group = sequences.slice(i, i + 4);
		const range = group.length === 1 ? String(i + 1) : `${i + 1}–${i + group.length}`;
		keyboard.copyText(size === 1 ? '📋 Copy' : '📋 Copy ' + range, group.join('\n'));
	}
	keyboard.row().text('OLL', 'page:OLL:0').text('Menu', 'menu').text('PLL', 'page:PLL:0');
	return { text, options: { parse_mode: 'HTML' as const, reply_markup: keyboard } };
}

const hints = {
	OLL: 'Keep the yellow cross on top. Match the yellow corner stickers on the top and sides.',
	PLL: 'Look for groups of matching colors on the sides. The colors may differ from the diagram.',
};
const frontHint = '▼ marks the front face.';

function selectedAlgorithm(item: CubeCase, favorite?: string) {
	return item.algorithms.find(({ moves }) => moves === favorite);
}

type FavoritesByCase = Record<string, string | undefined>;

function caseGrid(items: CubeCase[], favorites: FavoritesByCase, defaultImage?: string) {
	const keys = items.map((item) => selectedAlgorithm(item, favorites[item.id])?.grip.image ?? item.id);
	const rotated = keys.some((key, i) => key !== items[i].id);
	const keyboard = new InlineKeyboard();
	const mixed = items.some((item) => item.stage !== items[0].stage);
	for (const [i, item] of items.entries()) {
		if (i === columnsFor(items.length)) keyboard.row();
		const label = mixed ? `${item.stage} ${item.name}` : item.name;
		keyboard.text(label, 'case:' + item.id);
	}
	return { image: defaultImage && !rotated ? defaultImage : galleryImage(keys), keyboard };
}

export function clarifyCase(items: CubeCase[], favorites: FavoritesByCase) {
	const { image, keyboard } = caseGrid(items, favorites);
	keyboard.row().text('OLL', 'page:OLL:0').text('Menu', 'menu:open').text('PLL', 'page:PLL:0');
	return { image, keyboard, caption: '<b>Which case did you mean?</b>\nTap the button below that matches your diagram.' };
}

export function gallery(stage: Stage, page: number, favorites: FavoritesByCase = {}) {
	const pages = catalog[stage];
	const { image, keyboard } = caseGrid(pages[page], favorites, `${stage}:${page}`);
	if (pages.length > 1) {
		keyboard.row()
			.text('← Previous', `page:${stage}:${(page + pages.length - 1) % pages.length}`)
			.text('Next →', `page:${stage}:${(page + 1) % pages.length}`);
	}
	photoNavigation(keyboard, stage === 'OLL' ? 'PLL' : 'OLL', 0);
	const title = stage === 'OLL' ? 'OLL · Corner Orientation' : `${stage} · ${page + 1}/${pages.length}`;
	return {
		image,
		caption: `<b>${title}</b>\n${hints[stage]}\nRotate the cube to match the diagram. ${frontHint}`,
		keyboard,
	};
}

export function solution(item: CubeCase, favorite?: string, editing = false) {
	const { id, algorithms, name, stage, page } = item;
	const selected = selectedAlgorithm(item, favorite);
	const grip = editing ? undefined : selected?.grip;
	const keyboard = new InlineKeyboard();
	const lines = [`<b>${stage} ${name}</b>`, `${hints[stage]} ${frontHint}`];
	if (grip) {
		lines.push(`⭐ Favorite algorithm\n<code>${grip.formula}</code>`);
		keyboard.text('Change favorite', 'edit:' + id);
	} else {
		lines.push('Start each algorithm as shown. For y, rotate the whole cube in the direction of a U turn.');
		for (const [i, algorithm] of algorithms.entries()) {
			if (i === columnsFor(algorithms.length)) keyboard.row();
			lines.push(`<b>${i + 1}</b>${algorithm === selected ? ' ⭐' : ''}  <code>${algorithm.formula}</code>`);
			keyboard.text(`⭐ ${i + 1}`, `set:${id}:${algorithmKey(algorithm.moves)}`);
		}
		if (selected) keyboard.row().text('Remove from favorites', `clear:${id}:${algorithmKey(selected.moves)}`);
		else lines.push('Tap a numbered ⭐ button to show only that algorithm.');
	}
	if (stage === 'PLL') lines.push('If needed, finish by turning the top layer to align the side colors with their centers.');
	photoNavigation(keyboard, stage, page);
	return { image: grip?.image ?? id, caption: lines.join('\n\n'), keyboard };
}

const diagrams: Record<string, string> = images;

export async function show(ctx: Context, view: ReturnType<typeof gallery>) {
	const bytes = typeof view.image === 'string' ? Buffer.from(diagrams[view.image], 'base64') : view.image;
	const caption = { caption: view.caption, parse_mode: 'HTML' as const };
	const buttons = { reply_markup: view.keyboard };
	if (ctx.callbackQuery) {
		try {
			await ctx.editMessageMedia({ type: 'photo', media: new InputFile(bytes, 'cube.png'), ...caption }, buttons);
			return;
		} catch (error) {
			if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
			if (/message is not modified/i.test(error.description)) return;
			// Only a definite refusal to edit permits sending another message.
			if (!/message (?:to edit not found|can't be edited|cannot be edited)/i.test(error.description)) throw error;
		}
	}
	await ctx.replyWithPhoto(new InputFile(bytes, 'cube.png'), { ...caption, ...buttons });
}
