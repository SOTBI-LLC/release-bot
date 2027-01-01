import { z } from 'zod';
import { JIRA_PROJECT_KEY, JIRA_TARGET_STATUS_ID } from './config';

const NUMERIC_ID = /^\d{1,12}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9]*$/;

const SECONDS_THRESHOLD = 1e11;

function normalizeEpoch(value: number): number | null {
	if (!Number.isSafeInteger(value) || value <= 0) return null;
	return value < SECONDS_THRESHOLD ? value * 1000 : value;
}

/**
 * Время перехода приходит из smart value Jira Automation и может быть epoch-секундами,
 * epoch-миллисекундами или строкой ISO 8601 с offset вида `+03:00` либо `+0300`.
 */
export function parseTimestamp(input: string | number): number | null {
	if (typeof input === 'number') return normalizeEpoch(input);
	const value = input.trim();
	if (value === '') return null;
	if (/^\d+$/.test(value)) return normalizeEpoch(Number(value));
	const parsed = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
	return Number.isFinite(parsed) ? parsed : null;
}

const TimestampSchema = z.preprocess(
	(value) => (typeof value === 'string' || typeof value === 'number' ? parseTimestamp(value) : value),
	z.number().int().positive(),
);

/** Тело `POST /jira/webhook`: только поля, которые правило Jira Automation передаёт явно. */
export const JiraTransitionEventSchema = z
	.object({
		issueId: z.string().regex(NUMERIC_ID),
		issueKey: z.string().regex(ISSUE_KEY),
		projectKey: z.string().regex(PROJECT_KEY),
		fromStatusId: z.string().regex(NUMERIC_ID),
		toStatusId: z.string().regex(NUMERIC_ID),
		transitionedAt: TimestampSchema,
		changelogId: z.string().regex(NUMERIC_ID).optional(),
	})
	.strict();

export type JiraTransitionEvent = z.infer<typeof JiraTransitionEventSchema>;

export type EventVerdict = 'target' | 'other_project' | 'other_status' | 'same_status';

/** Статическая оценка по полям события, без обращения к Jira. */
export function classifyEvent(event: JiraTransitionEvent): EventVerdict {
	if (event.projectKey !== JIRA_PROJECT_KEY || !event.issueKey.startsWith(`${JIRA_PROJECT_KEY}-`)) return 'other_project';
	if (event.toStatusId !== JIRA_TARGET_STATUS_ID) return 'other_status';
	if (event.fromStatusId === event.toStatusId) return 'same_status';
	return 'target';
}

/** Точный ключ повтора одного сообщения; повтор с отклонением времени сворачивается в хранилище по допуску. */
export function eventKey(event: JiraTransitionEvent): string {
	return [event.issueId, event.transitionedAt, event.fromStatusId, event.toStatusId, event.changelogId ?? ''].join(':');
}
