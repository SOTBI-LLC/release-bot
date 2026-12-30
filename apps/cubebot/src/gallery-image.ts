import { crc32, deflateSync, inflateSync } from 'node:zlib';
import tiles from '../dist/tiles.json';
import { background, layout, tileHeight, tileWidth } from './layout';

const pixels: Record<string, string> = tiles;

function chunk(type: string, data: Buffer) {
	const result = Buffer.alloc(data.length + 12);
	result.writeUInt32BE(data.length, 0);
	result.write(type, 4);
	data.copy(result, 8);
	result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
	return result;
}

// One non-interlaced RGB PNG. Each line starts with filter byte 0, so the
// pre-rendered card rows can be copied intact, including arrows and labels.
export function galleryImage(keys: string[]) {
	const { width, height, cells } = layout(keys.length);
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;

	const stride = 1 + width * 3;
	const blank = Buffer.alloc(stride);
	blank.fill(Buffer.from(background.slice(1), 'hex'), 1);
	const rows = Buffer.alloc(stride * height, blank);
	const rowBytes = tileWidth * 3;
	for (const [i, { x, y }] of cells.entries()) {
		const tile = inflateSync(Buffer.from(pixels[keys[i]], 'base64'));
		for (let line = 0; line < tileHeight; line++) {
			tile.copy(rows, (y + line) * stride + 1 + x * 3, line * rowBytes, (line + 1) * rowBytes);
		}
	}
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(rows, { level: 1 })),
		chunk('IEND', Buffer.alloc(0)),
	]);
}
