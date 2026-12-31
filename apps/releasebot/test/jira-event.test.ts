import { describe, expect, it } from 'vitest';
import { JiraTransitionEventSchema, classifyEvent, eventKey, parseTimestamp } from '../src/jira/event';
import { isTransitionCurrent, resolveTransition, toStatusChanges } from '../src/jira/transition';
import type { JiraIssueSnapshot } from '../src/jira/transition';
import { FIRST_ENTRY_TIME, HISTORY_AFTER_CLOSE, HISTORY_AT_FIRST_ENTRY, HISTORY_AT_REENTRY, ISSUE, REENTRY_TIME, transitionEvent } from './jira-history';

const issue = (overrides: Partial<JiraIssueSnapshot> = {}): JiraIssueSnapshot => ({
	id: ISSUE.id,
	key: ISSUE.key,
	projectKey: ISSUE.projectKey,
	statusId: '10500',
	statusName: 'Ready to PROD',
	...overrides,
});

describe('webhook event contract', () => {
	it('accepts the rule body with epoch milliseconds and optional changelogId', () => {
		const parsed = JiraTransitionEventSchema.parse({ ...transitionEvent(), changelogId: undefined });
		expect(parsed).toEqual({ ...transitionEvent(), changelogId: undefined });
	});

	it.each([
		[1765202838, 1765202838000],
		['1765202838', 1765202838000],
		['1765202838571', 1765202838571],
		['2026-12-08T16:27:18.571+0300', FIRST_ENTRY_TIME],
		['2026-12-08T16:27:18.571+03:00', FIRST_ENTRY_TIME],
		[' 2026-12-08T13:27:18.571Z ', FIRST_ENTRY_TIME],
	])('normalizes transition time %j', (input, expected) => {
		expect(parseTimestamp(input)).toBe(expected);
	});

	it.each(['', 'yesterday', '2026-13-45', '0', -5])('rejects unusable transition time %j', (input) => {
		expect(parseTimestamp(input)).toBeNull();
	});

	it.each([
		[{ changelogId: 'abc' }],
		[{ issueKey: 'bh-1942' }],
		[{ issueKey: 'BH-0' }],
		[{ issueId: 10194 }],
		[{ fromStatusId: '' }],
		[{ transitionedAt: 'yesterday' }],
		[{ transitionedAt: FIRST_ENTRY_TIME, extra: 'field' }],
		[{ projectKey: undefined }],
	])('rejects malformed or unknown fields %j', (patch) => {
		expect(JiraTransitionEventSchema.safeParse({ ...transitionEvent(), ...patch }).success).toBe(false);
	});

	it('classifies events by project and status without calling Jira', () => {
		expect(classifyEvent(transitionEvent())).toBe('target');
		expect(classifyEvent(transitionEvent({ projectKey: 'OTHER', issueKey: 'OTHER-1942' }))).toBe('other_project');
		expect(classifyEvent(transitionEvent({ issueKey: 'BHX-1942' }))).toBe('other_project');
		expect(classifyEvent(transitionEvent({ fromStatusId: '3', toStatusId: '10100' }))).toBe('other_status');
		expect(classifyEvent(transitionEvent({ fromStatusId: '10500' }))).toBe('same_status');
	});

	it('keys a redelivery identically and a new transition differently', () => {
		expect(eventKey(transitionEvent())).toBe(eventKey(structuredClone(transitionEvent())));
		expect(eventKey(transitionEvent({ transitionedAt: REENTRY_TIME }))).not.toBe(eventKey(transitionEvent()));
	});
});

describe('transition resolution on anonymized Jira history', () => {
	it('identifies the first entry into Ready to PROD and redelivers it unambiguously', () => {
		for (const event of [transitionEvent(), transitionEvent({ changelogId: undefined })]) {
			expect(resolveTransition(issue(), HISTORY_AT_FIRST_ENTRY, event)).toEqual({ ok: true, transitionId: '58957', transitionedAt: FIRST_ENTRY_TIME });
		}
	});

	it('distinguishes exit and re-entry: the first transition no longer resolves, the new one does', () => {
		const current = issue();
		expect(resolveTransition(current, HISTORY_AT_REENTRY, transitionEvent())).toEqual({ ok: false, reason: 'event_not_latest_transition' });
		const reentry = { ...transitionEvent(), transitionedAt: REENTRY_TIME, changelogId: undefined };
		expect(resolveTransition(current, HISTORY_AT_REENTRY, reentry)).toEqual({ ok: true, transitionId: '59052', transitionedAt: REENTRY_TIME });
		expect(resolveTransition(current, HISTORY_AT_REENTRY, { ...reentry, changelogId: '59052' })).toEqual({ ok: true, transitionId: '59052', transitionedAt: REENTRY_TIME });
	});

	it('keeps a confirmed transition current only while it is the latest status change', () => {
		expect(isTransitionCurrent(issue(), HISTORY_AT_FIRST_ENTRY, '58957')).toBe(true);
		expect(isTransitionCurrent(issue(), HISTORY_AT_REENTRY, '58957')).toBe(false);
		expect(isTransitionCurrent(issue(), HISTORY_AT_REENTRY, '59052')).toBe(true);
	});

	it('does not start an attempt when the issue left the target status', () => {
		expect(resolveTransition(issue({ statusId: '6' }), HISTORY_AFTER_CLOSE, transitionEvent({ transitionedAt: REENTRY_TIME }))).toEqual({ ok: false, reason: 'not_in_target_status' });
		expect(isTransitionCurrent(issue(), HISTORY_AFTER_CLOSE, '59052')).toBe(false);
	});

	it('ignores description, comment, assignee and self-transition entries', () => {
		const history = [...HISTORY_AT_FIRST_ENTRY, { id: '58958', created: FIRST_ENTRY_TIME + 2000, items: [{ field: 'description' }, { field: 'assignee' }] }];
		const before = toStatusChanges(HISTORY_AT_FIRST_ENTRY).map((change) => change.id);
		expect(toStatusChanges(history).map((change) => change.id)).toEqual(before);
		expect(before).not.toContain('58861');
		expect(resolveTransition(issue(), history, transitionEvent({ changelogId: undefined }))).toEqual({ ok: true, transitionId: '58957', transitionedAt: FIRST_ENTRY_TIME });
	});

	it('rejects another issue, another project and a time outside the tolerance', () => {
		const { changelogId: _omitted, ...event } = transitionEvent();
		expect(resolveTransition(issue({ id: '1' }), HISTORY_AT_FIRST_ENTRY, event).ok).toBe(false);
		expect(resolveTransition(issue({ key: 'BH-9999' }), HISTORY_AT_FIRST_ENTRY, event).ok).toBe(false);
		expect(resolveTransition(issue({ projectKey: 'OTHER' }), HISTORY_AT_FIRST_ENTRY, event)).toEqual({ ok: false, reason: 'other_project' });
		expect(resolveTransition(issue(), HISTORY_AT_FIRST_ENTRY, { ...event, transitionedAt: FIRST_ENTRY_TIME + 3_600_000 })).toEqual({ ok: false, reason: 'event_not_latest_transition' });
		expect(resolveTransition(issue(), HISTORY_AT_FIRST_ENTRY, { ...event, transitionedAt: FIRST_ENTRY_TIME + 5_000 })).toEqual({ ok: true, transitionId: '58957', transitionedAt: FIRST_ENTRY_TIME });
		expect(resolveTransition(issue(), HISTORY_AT_FIRST_ENTRY, { ...event, fromStatusId: '3' })).toEqual({ ok: false, reason: 'event_not_latest_transition' });
	});

	it('does not resolve an ambiguous history with two status changes in one entry', () => {
		const ambiguous = [...HISTORY_AT_FIRST_ENTRY.slice(0, -1), { id: '58957', created: FIRST_ENTRY_TIME, items: [
			{ field: 'status', from: '10100', to: '3' },
			{ field: 'status', from: '3', to: '10500' },
		] }];
		expect(resolveTransition(issue(), ambiguous, transitionEvent({ changelogId: undefined }))).toEqual({ ok: false, reason: 'ambiguous' });
		expect(resolveTransition(issue(), [], transitionEvent({ changelogId: undefined }))).toEqual({ ok: false, reason: 'no_status_change' });
	});

	it('ignores nearby transitions from the same status to another destination without a history id', () => {
		const history = [
			{ id: '58955', created: FIRST_ENTRY_TIME - 2_000, items: [{ field: 'status', from: '10100', to: '3' }] },
			{ id: '58956', created: FIRST_ENTRY_TIME - 1_000, items: [{ field: 'status', from: '3', to: '10100' }] },
			HISTORY_AT_FIRST_ENTRY.at(-1)!,
		];
		expect(resolveTransition(issue(), history, transitionEvent({ changelogId: undefined }))).toEqual({
			ok: true, transitionId: '58957', transitionedAt: FIRST_ENTRY_TIME,
		});
	});

	it('requires a single candidate in the whole tolerance window when the history id is unknown', () => {
		// Выход и повторный вход из того же статуса в пределах десяти секунд: событие без ID записи нельзя отнести к одному из них.
		const twice = [...HISTORY_AT_FIRST_ENTRY,
			{ id: '58958', created: FIRST_ENTRY_TIME + 1_000, items: [{ field: 'status', from: '10500', to: '10100' }] },
			{ id: '58959', created: FIRST_ENTRY_TIME + 2_000, items: [{ field: 'status', from: '10100', to: '10500' }] },
		];
		expect(resolveTransition(issue(), twice, transitionEvent({ changelogId: undefined }))).toEqual({ ok: false, reason: 'ambiguous' });
		expect(resolveTransition(issue(), twice, { ...transitionEvent({ changelogId: undefined }), transitionedAt: FIRST_ENTRY_TIME + 2_000 })).toEqual({ ok: false, reason: 'ambiguous' });
		// С известным ID записи событие относится к последнему входу, а не к первому.
		expect(resolveTransition(issue(), twice, transitionEvent({ changelogId: '58959' }))).toEqual({ ok: true, transitionId: '58959', transitionedAt: FIRST_ENTRY_TIME + 2_000 });
		expect(resolveTransition(issue(), twice, transitionEvent())).toEqual({ ok: false, reason: 'event_not_latest_transition' });
	});
});
