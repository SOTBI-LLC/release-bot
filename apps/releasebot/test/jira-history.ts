import type { JiraHistoryEntry } from '../src/jira/transition';
import type { JiraTransitionEvent } from '../src/jira/event';

// Обезличенная история задачи BH: реальные записи Jira (ID, время, ID статусов) без людей, комментариев и вложений.
// 10500 — Ready to PROD, 10100 — deployed to dev, 3 — In Progress, 10000 — To Do, 6 — Closed, 10102 — Now on prod.
type Item = { field: string; from?: string | null; to?: string | null };

function entry(id: string, created: string, items: Item[]): JiraHistoryEntry {
	return { id, created: Date.parse(`${created}+03:00`), items: items.map((item) => ({ field: item.field, fieldId: item.field, from: item.from ?? null, to: item.to ?? null })) };
}

export const FIRST_ENTRY_TIME = Date.parse('2026-12-08T16:27:18.571+03:00');
export const REENTRY_TIME = Date.parse('2026-12-14T15:10:12.629+03:00');

const ENTRY_58957 = entry('58957', '2026-12-08T16:27:18.571', [{ field: 'status', from: '10100', to: '10500' }]);
const ENTRY_58992 = entry('58992', '2026-12-09T19:09:12.648', [{ field: 'status', from: '10500', to: '10100' }]);
const ENTRY_59052 = entry('59052', '2026-12-14T15:10:12.629', [{ field: 'status', from: '10100', to: '10500' }]);
const ENTRY_59054 = entry('59054', '2026-12-14T15:10:24.065', [{ field: 'assignee' }, { field: 'status', from: '10500', to: '6' }]);

/** История до первого входа в Ready to PROD включительно. */
export const HISTORY_AT_FIRST_ENTRY: JiraHistoryEntry[] = [
	entry('58858', '2026-12-02T20:11:53.874', [{ field: 'status', from: '10000', to: '3' }]),
	// Реальная запись Automation for Jira: смена исполнителя и «переход» статуса в самого себя.
	entry('58861', '2026-12-03T01:35:16.545', [{ field: 'assignee' }, { field: 'status', from: '3', to: '3' }]),
	entry('58886', '2026-12-04T18:30:10.133', [{ field: 'Comment' }]),
	entry('58940', '2026-12-08T01:48:23.408', [{ field: 'status', from: '3', to: '10100' }]),
	ENTRY_58957,
];

/** История после выхода из статуса и повторного входа: та же задача снова в Ready to PROD. */
export const HISTORY_AT_REENTRY: JiraHistoryEntry[] = [
	...HISTORY_AT_FIRST_ENTRY,
	ENTRY_58992,
	entry('58993', '2026-12-09T19:09:53.325', [{ field: 'resolution', to: '10000' }, { field: 'status', from: '10100', to: '6' }]),
	entry('59003', '2026-12-11T15:22:48.397', [{ field: 'status', from: '6', to: '10100' }]),
	entry('59004', '2026-12-11T15:22:53.428', [{ field: 'status', from: '10100', to: '10102' }]),
	entry('59005', '2026-12-11T15:23:33.363', [{ field: 'status', from: '10102', to: '10100' }]),
	ENTRY_59052,
];

/** Задача закрыта сразу после повторного входа. */
export const HISTORY_AFTER_CLOSE: JiraHistoryEntry[] = [...HISTORY_AT_REENTRY, ENTRY_59054];

export const ISSUE = { id: '10194', key: 'BH-1942', projectKey: 'BH' };

/** Тело webhook для первого входа BH-1942 в Ready to PROD. */
export function transitionEvent(overrides: Partial<JiraTransitionEvent> = {}): JiraTransitionEvent {
	return {
		issueId: ISSUE.id,
		issueKey: ISSUE.key,
		projectKey: ISSUE.projectKey,
		fromStatusId: '10100',
		toStatusId: '10500',
		transitionedAt: FIRST_ENTRY_TIME,
		changelogId: '58957',
		...overrides,
	};
}
