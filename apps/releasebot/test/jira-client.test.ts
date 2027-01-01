import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchIssueHistory, fetchIssueSnapshot } from '../src/jira/client';
import { FIRST_ENTRY_TIME } from './jira-history';
import { NOW, World } from './jira-world';

const jiraEnv = { JIRA_BASE_URL: env.JIRA_BASE_URL, JIRA_API_TOKEN: 'test-jira-token', JIRA_USER_EMAIL: '' as string };
const failure = async (run: () => Promise<unknown>) => {
	try {
		await run();
		return 'ok';
	} catch (error) {
		return error instanceof Error ? { message: error.message, transient: (error as { transient?: boolean }).transient, retryAfterMs: (error as { retryAfterMs?: number | null }).retryAfterMs } : String(error);
	}
};

afterEach(() => vi.restoreAllMocks());

describe('Jira read client', () => {
	it('reads the issue snapshot with a read-only Bearer token', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		expect(await fetchIssueSnapshot(jiraEnv, 'BH-1942')).toEqual({ id: '10194', key: 'BH-1942', projectKey: 'BH', statusId: '10500', statusName: 'Ready to PROD' });
		expect(world.calls[0]!.path).toBe('/rest/api/3/issue/BH-1942');
		expect(world.calls[0]!.url).toContain('fields=status,project');
		expect(world.calls[0]!.headers.Authorization).toBe('Bearer test-jira-token');
		expect(world.calls[0]!.headers.Accept).toBe('application/json');
	});

	it('uses Basic auth when the user email is configured', async () => {
		const world = new World();
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		await fetchIssueSnapshot({ ...jiraEnv, JIRA_USER_EMAIL: ' user@example.com ' }, 'BH-1942');
		expect(world.calls[0]!.headers.Authorization).toBe(`Basic ${btoa('user@example.com:test-jira-token')}`);
	});

	it('reads every changelog page oldest-first and parses the real +0300 timestamps', async () => {
		const world = new World().useFirstEntryHistory();
		world.history = [...world.history, ...Array.from({ length: 150 }, (_, index) => ({ id: String(60000 + index), created: NOW + index, items: [{ field: 'description' }] }))];
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const history = await fetchIssueHistory(jiraEnv, 'BH-1942');
		expect(history).toHaveLength(152);
		expect(history[1]).toEqual({ id: '58957', created: FIRST_ENTRY_TIME, items: [{ field: 'status', fieldId: 'status', from: '10100', to: '10500' }] });
		expect(history.at(-1)?.id).toBe('60149');
		expect(world.callsTo('/changelog').map((call) => new URL(call.url).search)).toEqual(['?startAt=0&maxResults=100', '?startAt=100&maxResults=100']);
	});

	it('advances by the returned entries when Jira caps the page below the requested maxResults', async () => {
		const world = new World().useFirstEntryHistory();
		world.history = [...world.history, ...Array.from({ length: 118 }, (_, index) => ({ id: String(60000 + index), created: NOW + index, items: [{ field: 'description' }] }))];
		world.historyPageLimit = 50;
		vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		const history = await fetchIssueHistory(jiraEnv, 'BH-1942');
		// Шаг по запрошенным 100 пропустил бы записи 50–99, среди которых может быть выход из статуса и повторный вход.
		expect(history.map((entry) => entry.id)).toEqual(['58940', '58957', ...Array.from({ length: 118 }, (_, index) => String(60000 + index))]);
		expect(world.callsTo('/changelog').map((call) => new URL(call.url).searchParams.get('startAt'))).toEqual(['0', '50', '100']);
	});

	it('rejects a page that makes no progress instead of reading it as the end of history', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ isLast: false, startAt: 0, maxResults: 100, total: 400, values: [] }));
		expect(await failure(() => fetchIssueHistory(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_history_stalled', transient: false, retryAfterMs: null });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('classifies Jira failures: permanent for 401 and malformed answers, transient for 5xx and network', async () => {
		const world = new World();
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
		world.jiraOutage = '401';
		expect(await failure(() => fetchIssueSnapshot(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_401', transient: false, retryAfterMs: null });
		world.jiraOutage = '503';
		expect(await failure(() => fetchIssueSnapshot(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_503', transient: true, retryAfterMs: 120000 });
		world.jiraOutage = 'network';
		expect(await failure(() => fetchIssueHistory(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_network', transient: true, retryAfterMs: null });
		world.jiraOutage = null;
		fetchMock.mockImplementation(async () => Response.json({ unexpected: true }));
		expect(await failure(() => fetchIssueSnapshot(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_schema', transient: false, retryAfterMs: null });
		expect(await failure(() => fetchIssueHistory(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_schema', transient: false, retryAfterMs: null });
	});

	it('refuses to call Jira without a token and bounds the history depth', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => Response.json({ unexpected: true }));
		expect(await failure(() => fetchIssueSnapshot({ ...jiraEnv, JIRA_API_TOKEN: '' }, 'BH-1942'))).toEqual({ message: 'jira_not_configured', transient: false, retryAfterMs: null });
		expect(fetchMock).not.toHaveBeenCalled();
		// Страницы по 100 записей без конца: как реальный сервер, ответ повторяет запрошенный startAt.
		fetchMock.mockImplementation(async (input) =>
			Response.json({ isLast: false, startAt: Number(new URL(input instanceof Request ? input.url : String(input)).searchParams.get('startAt')), values: Array.from({ length: 100 }, (_, index) => ({ id: String(index), created: '2026-12-30T09:00:00.000+0300', items: [] })) }),
		);
		expect(await failure(() => fetchIssueHistory(jiraEnv, 'BH-1942'))).toEqual({ message: 'jira_history_too_large', transient: false, retryAfterMs: null });
		expect(fetchMock).toHaveBeenCalledTimes(50);
	});
});
