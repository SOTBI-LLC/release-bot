// Algorithms and names adapted from the MIT-licensed catalogs in NOTICES.md.
// Group similar top patterns together. The order here is also the button order.
function entry(id: string, grouped: string[], name = id) {
	return { id, name, grouped };
}

export const catalog = {
	OLL: [
		[
			entry('21', [
				"(R U R' U) (R U' R' U) (R U2 R')",
				"(R U2 R' U') (R U R' U') (R U' R')",
				"F (R U R' U') (R U R' U') (R U R' U') F'",
				"(R' U' R U') (R' U R U') (R' U2 R)",
			], 'H Shape'),
			entry('22', [
				"(R U2) (R2 U') (R2 U') (R2 U2) R",
				"(R' U2) (R2 U) (R2 U) (R2 U2) R'",
				"f (R U R' U') S' (R U R' U') F'",
				"f (R U R' U') f' F (R U R' U') F'",
			], 'Pi Shape'),
			entry('23', [
				"R2 D (R' U2 R) D' (R' U2 R')",
				"R2 D' (R U2 R') D (R U2 R)",
				"(R U R' U) (R U2 R2) (U' R U') (R' U2 R)",
				"(R U R' U') (R U' R' U2) (R U' R' U2) (R U R')",
				"(R U R' U') (R U R' U') (R U R' U') (R' F R F') (R' F R F') (R' F R F')",
			], 'U Shape'),
			entry('24', [
				"(R U R) D (R' U' R) D' R2",
				"(r U R' U') (r' F R F')",
				"(R' F' r U) (R U' r' F)",
				"x' (R U R' D) (R U' R' D') x",
				"(R' F R F') (R' F R F') (R' F R F') (R U R' U') (R U R' U') (R U R' U')",
			], 'T Shape'),
			entry('25', [
				"R2 D' (R U' R') D (R U R)",
				"F' (r U R' U') (r' F R)",
				"(R U2 R) D (R' U2 R) D' R2",
				"(F R' F' r) (U R U' r')",
				"x (R' U R D') (R' U' R D) x'",
			], 'L Shape'),
			entry('26', [
				"(R U2 R' U') (R U' R')",
				"(L' U' L U') (L' U2 L)",
				"(R' U' R U') (R' U2 R)",
				"(L' U R U') (L U R')",
			], 'Anti-Sune'),
			entry('27', [
				"(R U R' U) (R U2 R')",
				"(L' U2 L U) (L' U L)",
				"(R' U2 R U) (R' U R)",
				"(L U L' U) (L U2 L')",
			], 'Sune'),
		],
	],
	PLL: [
		[
			entry('Ua', [
				"(R U R' U) (R' U' R2 U') (R' U R' U R)",
				"(M2 U M) U2 (M' U M2)",
				"(M2 U M') U2 (M U M2)",
				"(R2 U' S') U2 (S U' R2)",
				"(R2 U' R' U') (R U R U) (R U' R)",
			]),
			entry('Ub', [
				"(R' U R' U') (R' U' R' U) (R U R2)",
				"(M2 U' M') U2 (M U' M2)",
				"(M2 U' M) U2 (M' U' M2)",
				"(R2 U R U) (R' U' R' U') (R' U R')",
			]),
			entry('H', [
				"(M2 U M2) U2 (M2 U M2)",
				"(R2 S2 R2) U' (R2 S2 R2)",
				"(M2 U' M2) U2 (M2 U' M2)",
				"(M2 U2 M2) U (M2 U2 M2)",
			]),
			entry('Z', [
				"(M' U' M2) (U' M2 U') (M' U2 M2)",
				"(M U2 M2) (U2 M U') (M2 U' M2)",
				"(M' U M2) (U M2 U) (M' U2 M2)",
				"(M2 U M2 U) (M' U2) (M2 U2 M')",
				"(M2 U' M2 U') (M' U2) (M2 U2 M')",
			]),
			entry('Aa', [
				"x (R' U R') D2 (R U' R') D2 R2 x'",
				"x L2 D2 (L' U' L) D2 (L' U L')",
				"x' R2 D2 (R' U' R) D2 (R' U R') x",
				"(l' U R') D2 (R U' R') D2 R2 x'",
			]),
			entry('Ab', [
				"x R2 D2 (R U R') D2 (R U' R) x'",
				"x' (R U' R) D2 (R' U R) D2 R2 x",
				"(R' B' R U') (R D R') (U R D' R2) (B R)",
				"x' L2 D2 (L U L') D2 (L U' L)",
			]),
		],
		[
			entry('T', [
				"(R U R' U') (R' F R2 U') (R' U' R U) (R' F')",
				"F (R U' R' U) (R U R2) (F' R) (U R U' R')",
				"(l b d') (L' U' F U2) (L' U' L' U) (L U' f') (S M r u) (E U' R')",
				"(R U R' U') (R' F R2) (U' R' U F') (L' U L)",
				"(R2 u R2 u' R2) (F2 u' F2 u F2)",
			]),
			entry('F', [
				"(R' U' F') (R U R' U') (R' F R2 U') (R' U' R U) (R' U R)",
				"(R' U' R U') (R' U R U) (R2 F' R U) (R U' R') (F U R)",
				"(R' F R f') (R' F R2 U) (R' U' R' F') (R2 U R' S)",
				"(R' U R U') (R2 F' U' F) U (R F R' F') R2",
				"(R2 F R F') R' (U' F' U F) R2 (U R' U' R)",
			]),
			entry('Ja', [
				"x R2 (F R F' R) U2 (r' U r U2) x'",
				"(R' U L') U2 (R U' R') U2 R L",
				"L' (R' U2 R) (U R' U2) (L U' R)",
				"(L' U' L) F (L' U' L U) L (F' L2 U L)",
				"(R U' L' U) (R' U2 L) (U' L' U2 L)",
				"B2 (R' U' R) B2 (L' D L' D') L2",
				"(L U' R' U) (L' U2 R) (U' R' U2 R)",
				"(R' U2 R U) (R' U2 L) (U' R U L')",
			]),
			entry('Jb', [
				"(R U R' F') (R U R' U') (R' F R2 U') R'",
				"(R U R2 F') (R U R U' R') (F R U' R')",
				"(R U2 R' U') (R U2 L') (U R' U' L)",
				"(r' F R F') (r U2 R') (U R U2 R')",
				"(L' U R U') (L U2 R') (U R U2 R')",
			]),
			entry('Ra', [
				"(R U' R' U') (R U R) D (R' U' R) D' (R' U2 R')",
				"(R U R' F') (R U2 R' U2) (R' F R U) (R U2 R')",
				"(R U2 R) D (R' U R) D' (R' U' R' U) (R U R')",
				"(L U2 L' U2) (L F') (L' U' L U) (L F L2)",
				"(R U' R' U') (R U R' U) (R' D' R) (U' R' D) (R2 U R')",
			]),
			entry('Rb', [
				"(R' U2 R U2) (R' F) (R U R' U') (R' F' R2)",
				"(R2 F) (R U R U') (R' F' R U2) (R' U2 R)",
				"(R' U R U) (R' U' R') D' (R U R') D (R U2 R)",
				"(R' U2 R') D' (R U' R') D (R U R U') (R' U' R)",
			]),
		],
		[
			entry('Ga', [
				"R2 (U R' U R') (U' R U' R2) (D U') (R' U R) D'",
				"R2 (u R' U R') (U' R u' R2) (F' U F)",
				"R2 (U R' U R') (U' R U' R2) (U' D) (R' U R) D'",
				"(R U R' F') (R U R' U') (R' F R U') (R' F R2) (U' R' U') (R U R' F')",
				"D' R2 (U R' U R') (U' R U' R2) (U' D) (R' U R)",
			]),
			entry('Gb', [
				"(R' U' R) (U D') R2 (U R' U R) (U' R U' R2) D",
				"(F' U' F) R2 (u R' U R) (U' R u' R2)",
				"(R' U' R) (D' U) R2 (U R' U R) (U' R U' R2) D",
				"D (R' U' R) (U D') R2 (U R' U R) (U' R U' R2)",
				"(R' d' F) R2 (u R' U R) (U' R u' R2)",
			]),
			entry('Gc', [
				"R2 (U' R U' R) (U R' U R2) (U D') (R U' R') D",
				"(R2 F2) (R U2 R U2) (R' F) (R U R' U') (R' F R2)",
				"D R2 (U' R U' R) (U R' U R2) (D' U) (R U' R')",
				"R2 (U' R U' R) (U R' U R2) (D' U) (R U' R') D",
				"R2 (u' R U' R) (U R' u R2) (f R' f')",
			]),
			entry('Gd', [
				"(R U R' U') D R2 (U' R U' R') (U R' U R2) D'",
				"(R2 F') (R U R U') (R' F' R U2) (R' U2 R') (F2 R2)",
				"D' (R U R' U') D R2 (U' R U' R') (U R' U R2)",
				"(R U R') y' (R2 u' R U') (R' U R' u) R2",
			]),
			entry('Na', [
				"(R U R' U) (R U R' F') (R U R' U') (R' F R2) (U' R' U2) (R U' R')",
				"F' (R U R' U') (R' F R2) (F U' R' U') (R U F' R')",
				"(R U R' U2) (R U R2 F') (R U R U') (R' F R U') R' (U' R U' R')",
				"(R F U' R') (U R U) (F' R2 F' R) (U R U' R') F",
				"(r' D r U2) (r' D r U2) (r' D r U2) (r' D r U2) (r' D r)",
			]),
			entry('Nb', [
				"(R' U R U') (R' F' U' F) (R U R' U') (R U') (f R f')",
				"(R' U R U') (R' F' U' F) (R U R' F) (R' F') (R U' R)",
				"(F r' F' r) (U r U' r2) (D' F r U) (r' F' D r)",
				"(r' D' F r) (U' r' F' D) (r2 U r' U') (r' F r F')",
				"(R' U L' U2 R U' L) (R' U L' U2 R U' L)",
			]),
		],
		[
			entry('E', [
				"x' (R U' R' D) (R U R' D') (R U R' D) (R U' R' D') x",
				"x' (L' U L D') (L' U' L D) (L' U' L D') (L' U L D)",
				"x' D (R U R' D') (R U' R' D) (R U' R' D') (R U R') x",
				"(R' U' R' D') (R U' R' D) (R U R' D') (R U R' D) R2",
				"(R2 U F') (R' U R U') (R' U R U') (R' U R U') (F U' R2)",
			]),
			entry('V', [
				"(R' U R' U') (R D' R' D) R' (U D' R2) (U' R2 D R2)",
				"D2 (R' U R) D' (R2 U' R' U) (R' U R' D') (R U2 R')",
				"(R' U R U') (R' f') (U' R U2 R') (U' R U' R') (f R)",
				"(R U' R U) (R' D R D') R (U' D R2) (U R2 D' R2)",
				"(R' U R' U') y (R' F' R2 U') (R' U R') (F R F)",
			]),
			entry('Y', [
				"F (R U' R' U') (R U R' F') (R U R' U') (R' F R F')",
				"(F R' F' R) (U R U' R') (F R U' R') (U R U R') F'",
				"(F R' F) (R2 U' R' U') (R U R' F') (R U R' U') F'",
				"(R2 U') (R2 U') (R2 U) (F U F' R2) (F U' F')",
				"(F R' F') (R U R U') (R2 U' R U) R (f' U' f)",
			]),
		],
	],
};
