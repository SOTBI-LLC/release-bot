import { randomInt } from 'node:crypto';

const axes = ['RL', 'UD', 'FB'];
const suffixes = ['', "'", '2'];

export const batchSizes = [1, 5, 12] as const;
export type BatchSize = typeof batchSizes[number];

export function batchSize(value: string) {
	return batchSizes.find((size) => String(size) === value);
}

// Training scrambles use random turns, not a solver for random cube states.
export function scramble() {
	const moves: string[] = [];
	let previous = '';
	for (let i = 0; i < 20; i++) {
		const available = axes.filter((axis) => axis !== previous);
		const axis = available[randomInt(available.length)];
		moves.push(axis[randomInt(2)] + suffixes[randomInt(suffixes.length)]);
		previous = axis;
	}
	return moves.join(' ');
}
