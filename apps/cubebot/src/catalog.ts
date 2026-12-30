import generated from '../dist/catalog.json';

export type Stage = keyof typeof generated;

function pages(stage: Stage) {
	return generated[stage].map((items, page) => items.map((item) => ({ ...item, stage, page })));
}

export const catalog = { OLL: pages('OLL'), PLL: pages('PLL') };
export const cases = Object.values(catalog).flat(2);
export type CubeCase = typeof cases[number];

function normalizeName(input: string) {
	return input.toLowerCase().replace(/[\s-]+/g, '');
}

export function findCases(input: string, stage?: Stage) {
	const name = normalizeName(input);
	const pllCode = name.replace(/perm$/, '');
	const matches: CubeCase[] = [];
	for (const item of cases) {
		if (stage && item.stage !== stage) continue;
		const query = item.stage === 'PLL' ? pllCode : name;
		const label = normalizeName(item.name);
		// An exact code such as H takes priority over a longer name such as H Shape.
		if (item.id === input || label === query) return [item];
		if (query && label.startsWith(query)) matches.push(item);
	}
	return matches;
}

// Telegram limits callback_data to 64 bytes. Each move starts with a letter.
export function algorithmKey(moves: string) {
	return moves.replaceAll(' ', '');
}
