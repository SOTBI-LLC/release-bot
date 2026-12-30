import { mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { background, layout, tileWidth } from '../src/layout.ts';
import { catalog } from './algorithms.ts';
import { align, destinations, diagram } from './cube.ts';

const palette = { U: '#ffda36', F: '#24c58e', R: '#ff912f', B: '#4795ff', L: '#fa455e' };

function arrows(pattern) {
	const points = [[-64,-64], [0,-64], [64,-64], [64,0], [64,64], [0,64], [-64,64], [-64,0]];
	const moves = destinations(pattern);
	return moves.map((to, from) => {
		const swap = moves[to] === from;
		if (from === to || (swap && from > to)) return '';
		const [x, y] = points[from];
		const [dx, dy] = [points[to][0] - x, points[to][1] - y];
		const length = Math.hypot(dx, dy);
		const angle = Math.atan2(dy, dx) * 180 / Math.PI;
		const color = from % 2 ? '#1553ab' : '#912046';
		return `<g transform="translate(${x} ${y}) rotate(${angle})" fill="${color}">
			<path d="M11 0 H${length - 13}" stroke="#ffda36" stroke-width="10"/>
			<path d="M11 0 H${length - 13}" stroke="${color}" stroke-width="5" stroke-linecap="round"/>
			<path d="M${length - 5} 0 l-16 -9 v18 Z"/>
			${swap ? '<path d="M5 0 l16 -9 v18 Z"/>' : ''}
		</g>`;
	}).join('');
}

function tile(pattern, stage, label) {
	const colors = [...pattern].map((face) => (stage === 'OLL' && face !== 'U' ? '#40556b' : palette[face]));
	const stickers = colors.map((fill, i) => {
		const x = (i % 3 - 1) * 64 - 29;
		const side = Math.floor(i / 3) - 3;
		const y = i < 9 ? (side + 2) * 64 - 29 : -126;
		return `<rect transform="rotate(${Math.max(0, side) * 90})" x="${x}" y="${y}" width="58" height="${i < 9 ? 58 : 24}" rx="6" fill="${fill}"/>`;
	});
	return `${stickers.join('')}
		${stage === 'PLL' ? arrows(pattern) : ''}
		<path d="M-9 138 H9 L0 148 Z" fill="#9aafc4"/>
		<text x="0" y="191" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="38" fill="white">${label}</text>`;
}

const images = {};
const pixels = {};

function compressRepeats(moves) {
	return moves.replace(/(\([^()]+\))(?: \1)+/g, (run, group) => group + (run.split('(').length - 1));
}

async function render(key, tiles) {
	const { width, height, cells } = layout(tiles.length);
	const groups = cells.map(({ x, y }, i) =>
		`<g transform="translate(${x + tileWidth / 2},${y + 150})">${tiles[i]}</g>`
	);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<rect width="100%" height="100%" fill="${background}"/>${groups.join('')}</svg>`;
	const png = await sharp(Buffer.from(svg)).png({ palette: true, colours: 64, dither: 0 }).toBuffer();
	images[key] = png.toString('base64');
	if (tiles.length === 1) {
		// Store the card's RGB pixels so the Worker can assemble any combination of grips.
		const rgb = await sharp(png).removeAlpha().raw().toBuffer();
		pixels[key] = deflateSync(rgb).toString('base64');
	}
}

// Build once for the Worker. No image host or native modules are needed at runtime.
const output = {};
for (const [stage, pages] of Object.entries(catalog)) {
	output[stage] = [];
	for (const [index, page] of pages.entries()) {
		const tiles = [];
		const items = [];
		for (const { id, name, grouped } of page) {
			// The original ungrouped moves are the persistent favorite, independent of setup turns.
			const moves = grouped.map((line) => line.replace(/[()]/g, ''));
			const { pattern, formulas } = align(id, moves);
			const image = tile(pattern, stage, name);
			tiles.push(image);
			await render(id, [image]);
			const algorithms = [];
			for (const [i, aligned] of formulas.entries()) {
				const formula = aligned.slice(0, -moves[i].length) + compressRepeats(grouped[i]);
				// Only a leading y rotation keeps the last layer on top.
				const rotation = /^y['2]? /.exec(formula)?.[0] ?? '';
				const key = rotation ? id + ':' + rotation.trim() : id;
				const grip = { image: key, formula: formula.slice(rotation.length) };
				algorithms.push({ moves: moves[i], formula, grip });
				if (!images[key]) await render(key, [tile(diagram(aligned.slice(rotation.length)), stage, name)]);
			}
			items.push({ id, name, algorithms });
		}
		output[stage].push(items);
		await render(`${stage}:${index}`, tiles);
	}
}

const out = new URL('../dist/', import.meta.url);
await mkdir(out, { recursive: true });
await writeFile(new URL('catalog.json', out), JSON.stringify(output));
await writeFile(new URL('diagrams.json', out), JSON.stringify(images));
await writeFile(new URL('tiles.json', out), JSON.stringify(pixels));
