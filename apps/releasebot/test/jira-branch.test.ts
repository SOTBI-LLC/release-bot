import { describe, expect, it } from 'vitest';
import { compareSnapshots, extractIssueKeys, isPullForIssue, selectGroupPulls } from '../src/jira/branchKey';

const KEY = 'BH-1942';

describe('issue key in the source branch name', () => {
	it.each(['BH-1942', 'fix/BH-1942', 'feature/BH-1942', 'feature/BH-1942-description', 'fix/BH-1942_fix', 'BH-1942-hotfix', 'release/BH-1942'])('finds exactly the key in %s', (ref) => {
		expect(extractIssueKeys(ref)).toEqual([KEY]);
	});

	it.each(['BH-19420', 'XBH-1942', 'bh-1942', 'feature/rewrite', 'BH-194'])('does not match %s', (ref) => {
		expect(extractIssueKeys(ref)).not.toContain(KEY);
	});

	it('treats two keys in one branch as not a single match', () => {
		expect(extractIssueKeys('feature/BH-1942-BH-1918')).toEqual([KEY, 'BH-1918']);
		expect(isPullForIssue({ state: 'open', baseRef: 'master', headRef: 'feature/BH-1942-BH-1918' }, KEY)).toBe(false);
	});

	it('requires an open PR into master', () => {
		const pull = { state: 'open', baseRef: 'master', headSha: 'aaa', headRef: 'feature/BH-1942' };
		expect(isPullForIssue({ ...pull, headRef: 'feature/rewrite' }, KEY)).toBe(false);
		expect(isPullForIssue({ ...pull, baseRef: 'main' }, KEY)).toBe(false);
		expect(isPullForIssue({ ...pull, state: 'closed' }, KEY)).toBe(false);
		expect(isPullForIssue(pull, KEY)).toBe(true);
	});
});

describe('agreed group', () => {
	const candidate = (repo: string, number: number, headRef: string, baseRef = 'master') => ({ repo, number, headRef, baseRef, title: 'ignored', state: 'open', headSha: 'sha' });

	it('keeps all matching PRs across repositories, ordered by repository and number', () => {
		const group = selectGroupPulls(
			[
				candidate('SOTBI-LLC/timetable', 7, 'feature/BH-1942'),
				candidate('SOTBI-LLC/sotbisrv', 12, 'BH-1942'),
				candidate('SOTBI-LLC/sotbisrv', 9, 'fix/BH-1942_fix'),
				candidate('SOTBI-LLC/sotbisrv', 13, 'BH-19420'),
				candidate('SOTBI-LLC/reporter', 3, 'BH-1942', 'develop'),
			],
			KEY,
		);
		expect(group.map((pull) => `${pull.repo}#${pull.number}`)).toEqual(['SOTBI-LLC/sotbisrv#9', 'SOTBI-LLC/sotbisrv#12', 'SOTBI-LLC/timetable#7']);
	});

	it('compares snapshots regardless of enumeration order', () => {
		const snapshot = [
			{ repo: 'SOTBI-LLC/sotbisrv', number: 9, headSha: 'aaa' },
			{ repo: 'SOTBI-LLC/timetable', number: 7, headSha: 'bbb' },
		];
		expect(compareSnapshots(snapshot, [...snapshot].reverse())).toEqual([]);
	});

	it('reports opened, closed, rebased and re-targeted pulls', () => {
		const snapshot = [
			{ repo: 'SOTBI-LLC/sotbisrv', number: 9, headSha: 'aaa' },
			{ repo: 'SOTBI-LLC/timetable', number: 7, headSha: 'bbb' },
			{ repo: 'SOTBI-LLC/reporter', number: 3, headSha: 'ccc' },
		];
		const changes = compareSnapshots(snapshot, [
			{ repo: 'SOTBI-LLC/sotbisrv', number: 9, headSha: 'aab' },
			{ repo: 'SOTBI-LLC/timetable', number: 7, headSha: 'bbb' },
			{ repo: 'SOTBI-LLC/excelgen', number: 1, headSha: 'ddd' },
		]);
		expect(changes).toEqual([
			{ kind: 'sha_changed', repo: 'SOTBI-LLC/sotbisrv', number: 9, detail: 'появился новый коммит' },
			{ kind: 'removed', repo: 'SOTBI-LLC/reporter', number: 3, detail: 'PR закрыт или переведён на другую базу' },
			{ kind: 'added', repo: 'SOTBI-LLC/excelgen', number: 1, detail: 'найден новый PR' },
		]);
	});
});
