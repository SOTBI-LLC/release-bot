// Axes point right, up and towards the viewer. A sticker's outward coordinate
// is ±2, while its other two coordinates identify the cubie (-1, 0 or 1).
type Point = [number, number, number];
const row = [-1, 0, 1];
const faces: Record<string, (a: number, b: number) => Point> = {
	U: (x, z) => [x, 2, z],
	B: (x, y) => [x, y, -2],
	R: (z, y) => [2, y, z],
	F: (x, y) => [-x, y, 2],
	L: (z, y) => [-2, y, -z],
	D: (x, z) => [x, -2, z],
};

// Axis, direction of the face normal, minimum layer (0 includes a second layer).
const moves: Record<string, [number, number, number]> = {
	R: [0, 1, 1], L: [0, -1, 1], U: [1, 1, 1], D: [1, -1, 1], F: [2, 1, 1], B: [2, -1, 1],
	r: [0, 1, 0], l: [0, -1, 0], f: [2, 1, 0], b: [2, -1, 0], u: [1, 1, 0], d: [1, -1, 0],
	M: [0, -1, 0], S: [2, 1, 0], E: [1, -1, 0], x: [0, 1, -2], y: [1, 1, -2],
};

function turn(token: string) {
	const face = token[0];
	if (!(face in moves) || !/^[a-zA-Z]['2]?$/.test(token)) throw new Error('Invalid move ' + token);
	const [axis, sign, layer] = moves[face];
	const a = (axis + 1) % 3;
	const b = (axis + 2) % 3;
	const direction = token[1] === "'" ? -sign : sign;
	const middleOnly = face === 'M' || face === 'S' || face === 'E';
	return (p: Point) => {
		if (middleOnly ? p[axis] !== 0 : p[axis] * sign < layer) return;
		if (token[1] === '2') [p[a], p[b]] = [-p[a], -p[b]];
		else [p[a], p[b]] = [direction * p[b], -direction * p[a]];
	};
}

function color([x, y, z]: Point) {
	if (Math.abs(x) === 2) return x > 0 ? 'R' : 'L';
	if (Math.abs(y) === 2) return y > 0 ? 'U' : 'D';
	return z > 0 ? 'F' : 'B';
}

// Follow each sticker through the solution. Its destination on a solved cube
// gives its starting color. Read U in rows and the perimeter clockwise from B.
export function diagram(algorithm: string) {
	const turns = algorithm.split(' ').map(turn);
	function trace(p: Point) {
		for (const move of turns) move(p);
		return color(p);
	}
	const labels = new Map(Object.entries(faces).map(([name, pos]) => [trace(pos(0, 0)), name]));
	let pattern = '';
	for (const [name, pos] of Object.entries(faces)) {
		for (const b of row) {
			for (const a of row) {
				const point = pos(a, b);
				const lastLayer = point[1] > 0;
				const sticker = labels.get(trace(point));
				if (lastLayer) pattern += sticker;
				else if (sticker !== name) throw new Error('Disturbs the first two layers: ' + algorithm);
			}
		}
	}
	return pattern;
}

// Walk clockwise from the back-left corner, alternating corners and edges.
// The first two stickers of each side identify their destination side.
export function destinations(pattern: string) {
	return Array.from({ length: 8 }, (_, i) => {
		const side = Math.floor(i / 2);
		const face = pattern[9 + 3 * side + i % 2];
		return 'BRFL'.indexOf(face) * 2 + i % 2;
	});
}

// Keep the original moves as favorite IDs. Align the starting grip with y
// and, if needed, adjust U before the algorithm while the top is still up.
export function align(id: string, algorithms: string[]) {
	const pll = /^[A-Z]/.test(id);
	const key = (pattern: string) => pll ? pattern : pattern.replace(/[^U]/g, '.');
	const variants = algorithms.map((moves) => {
		const options = [];
		for (const grip of ['', 'y', "y'", 'y2']) {
			for (const setup of pll ? ['', 'U', "U'", 'U2'] : ['']) {
				const formula = [grip, setup, moves].filter(Boolean).join(' ');
				options.push({ formula, pattern: diagram(formula) });
			}
		}
		return options;
	});
	// Choose the alignment with the fewest displaced pieces. Match the Ja
	// diagram on Speedsolving (left corners and left/front edges exchanged).
	const cost = (pattern: string) => destinations(pattern).filter((to, i) => to !== i).length;
	let pattern = variants[0][0].pattern;
	if (id === 'Ja') pattern = 'UUUUUUUUULBBRRRFLLBFF';
	else if (pll) {
		for (const option of variants[0]) {
			if (cost(option.pattern) < cost(pattern)) pattern = option.pattern;
		}
	}
	const formulas = variants.map((options) => {
		const match = options.find((option) => key(option.pattern) === key(pattern));
		if (!match) throw new Error('No common grip for ' + id + ' ' + options[0].formula);
		return match.formula;
	});
	return { pattern, formulas };
}
