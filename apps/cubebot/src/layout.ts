/** Keep the diagrams and Telegram buttons in the same rows. */
export function columnsFor(count: number) {
	return count <= 3 ? count : Math.ceil(count / 2);
}

export const tileWidth = 320;
export const tileHeight = 360;
export const background = '#101d2b';

// Center the last row when it has fewer cases than the first.
export function layout(count: number) {
	const columns = columnsFor(count);
	const cells = Array.from({ length: count }, (_, i) => {
		const row = Math.floor(i / columns);
		const rowSize = Math.min(columns, count - row * columns);
		return { x: ((columns - rowSize) / 2 + i % columns) * tileWidth, y: row * tileHeight };
	});
	return { width: columns * tileWidth, height: Math.ceil(count / columns) * tileHeight, cells };
}
