import { describe, expect, it } from 'vitest';
import { JiraMergeConfigError, isJiraMergeEnabled, parseRepositories, repositoriesScope } from '../src/jira/config';

const INITIAL = 'SOTBI-LLC/sotbisrv,SOTBI-LLC/timetable,SOTBI-LLC/motivation,SOTBI-LLC/parser1c,SOTBI-LLC/reporter,SOTBI-LLC/excelgen,SOTBI-LLC/notifier';
const SEVEN = ['SOTBI-LLC/sotbisrv', 'SOTBI-LLC/timetable', 'SOTBI-LLC/motivation', 'SOTBI-LLC/parser1c', 'SOTBI-LLC/reporter', 'SOTBI-LLC/excelgen', 'SOTBI-LLC/notifier'];

function rejection(value: string | undefined): string {
	try {
		parseRepositories(value);
		return 'ok';
	} catch (error) {
		return error instanceof JiraMergeConfigError ? error.code : `unexpected:${String(error)}`;
	}
}

describe('repository list', () => {
	it('parses the initial seven repositories in configuration order', () => {
		expect(parseRepositories(INITIAL)).toEqual(SEVEN);
	});

	it('changes the search scope by configuration alone', () => {
		expect(parseRepositories(' SOTBI-LLC/sotbisrv , other/new-repo ')).toEqual(['SOTBI-LLC/sotbisrv', 'other/new-repo']);
		expect(repositoriesScope(parseRepositories(`${INITIAL},SOTBI-LLC/eighth`))).not.toBe(repositoriesScope(SEVEN));
		expect(repositoriesScope(parseRepositories(INITIAL))).toBe(repositoriesScope([...SEVEN].reverse()));
	});

	it.each<[string | undefined, string]>([
		[undefined, 'repositories_missing'],
		['', 'repositories_missing'],
		['   ', 'repositories_missing'],
		['SOTBI-LLC', 'repository_invalid'],
		['SOTBI-LLC/sotbisrv/extra', 'repository_invalid'],
		['SOTBI-LLC/sotbisrv,,SOTBI-LLC/timetable', 'repository_invalid'],
		['SOTBI-LLC/sotbisrv,SOTBI-LLC/', 'repository_invalid'],
		['/sotbisrv', 'repository_invalid'],
		['SOTBI-LLC/sot bisrv', 'repository_invalid'],
		['SOTBI-LLC/sotbisrv,sotbi-llc/Sotbisrv', 'repository_duplicate'],
	])('rejects %j with %s', (value, code) => {
		expect(rejection(value)).toBe(code);
	});

	it('rejects more than fifty repositories', () => {
		expect(rejection(Array.from({ length: 51 }, (_, index) => `owner/repo-${index}`).join(','))).toBe('too_many_repositories');
		expect(parseRepositories(Array.from({ length: 50 }, (_, index) => `owner/repo-${index}`).join(','))).toHaveLength(50);
	});
});

describe('enable flag', () => {
	it('enables only the explicit "true"', () => {
		expect(isJiraMergeEnabled('true')).toBe(true);
	});

	it.each([undefined, '', 'false', 'TRUE', 'True', '1', 'yes', 'on'])('keeps the integration disabled for %j', (value) => {
		expect(isJiraMergeEnabled(value)).toBe(false);
	});
});
