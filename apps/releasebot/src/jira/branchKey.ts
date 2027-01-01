// Ключ Jira — `PROJECT-123`, ограниченный началом или концом имени либо символом, отличным
// от латинской буквы и цифры. `_` и `-` считаются разделителями: `fix/BH-1942_fix` подходит.
// Подстроки внутри другого ключа (`XBH-1942`) или номера (`BH-19420`) не совпадают.
const ISSUE_KEY = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]*-[0-9]+)(?![A-Za-z0-9])/g;

export const JIRA_KEY_IN_BRANCH = ISSUE_KEY;

export interface PullCandidate {
	repo: string;
	number: number;
	title: string;
	state: string;
	baseRef: string;
	headRef: string;
	headSha: string;
}

/** Все различные ключи Jira в имени ветки, в порядке появления. */
export function extractIssueKeys(ref: string): string[] {
	return [...new Set(ref.match(ISSUE_KEY) ?? [])];
}

/** Отрытый PR в `master`, в имени исходной ветки которого ровно один ключ — ключ задачи. */
export function isPullForIssue(pull: Pick<PullCandidate, 'state' | 'baseRef' | 'headRef'>, issueKey: string, baseRef = 'master'): boolean {
	if (pull.state !== 'open' || pull.baseRef !== baseRef) return false;
	const keys = extractIssueKeys(pull.headRef);
	return keys.length === 1 && keys[0] === issueKey;
}

/** Согласованная группа: только подходящие PR, порядок не зависит от выдачи GitHub. */
export function selectGroupPulls<T extends PullCandidate>(pulls: T[], issueKey: string, baseRef = 'master'): T[] {
	return pulls
		.filter((pull) => isPullForIssue(pull, issueKey, baseRef))
		.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

export interface SnapshotPull {
	repo: string;
	number: number;
	headSha: string;
}

export interface SnapshotChange {
	kind: 'added' | 'removed' | 'sha_changed';
	repo: string;
	number: number;
	detail: string;
}

/**
 * Сравнивает повторный обход с зафиксированным снимком по парам «репозиторий и номер» и head SHA.
 * Пустой результат означает, что группа и версии кода не изменились.
 */
export function compareSnapshots(expected: SnapshotPull[], actual: SnapshotPull[]): SnapshotChange[] {
	const before = new Map(expected.map((pull) => [`${pull.repo}#${pull.number}`, pull.headSha]));
	const after = new Map(actual.map((pull) => [`${pull.repo}#${pull.number}`, pull.headSha]));
	const changes: SnapshotChange[] = [];
	for (const [key, sha] of before) {
		if (!after.has(key)) changes.push({ kind: 'removed', ...fromKey(key), detail: 'PR закрыт или переведён на другую базу' });
		else if (after.get(key) !== sha) changes.push({ kind: 'sha_changed', ...fromKey(key), detail: 'появился новый коммит' });
	}
	for (const key of after.keys()) {
		if (!before.has(key)) changes.push({ kind: 'added', ...fromKey(key), detail: 'найден новый PR' });
	}
	return changes;
}

function fromKey(key: string): { repo: string; number: number } {
	const index = key.lastIndexOf('#');
	return { repo: key.slice(0, index), number: Number(key.slice(index + 1)) };
}
