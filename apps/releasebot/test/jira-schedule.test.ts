import { describe, expect, it } from 'vitest';
import { ATTEMPT_TTL_MS, CHECK_INTERVAL_MS, MAX_BACKOFF_MS, alarmTimeFor, backoffDelay } from '../src/jira/schedule';

const MINUTE = 60 * 1000;

describe('attempt schedule', () => {
	it('checks every two minutes after a successful round', () => {
		expect(CHECK_INTERVAL_MS).toBe(2 * MINUTE);
		expect(backoffDelay(0)).toBe(2 * MINUTE);
	});

	it('backs off exponentially on consecutive transient failures, capped at thirty minutes and the deadline', () => {
		expect([1, 2, 3, 4, 5, 6, 7].map((failures) => backoffDelay(failures) / MINUTE)).toEqual([2, 4, 8, 16, 30, 30, 30]);
		expect(MAX_BACKOFF_MS).toBe(30 * MINUTE);
		expect(backoffDelay(40)).toBeLessThanOrEqual(ATTEMPT_TTL_MS);
	});

	it('honours a longer Retry-After from the source', () => {
		expect(backoffDelay(1, 20 * MINUTE)).toBe(20 * MINUTE);
		expect(backoffDelay(3, 1 * MINUTE)).toBe(8 * MINUTE);
		expect(backoffDelay(1, 3 * 60 * MINUTE)).toBe(ATTEMPT_TTL_MS);
	});

	it('fires the alarm at the next check but never later than the deadline', () => {
		expect(alarmTimeFor(1_000, 5_000)).toBe(1_000);
		expect(alarmTimeFor(9_000, 5_000)).toBe(5_000);
		expect(alarmTimeFor(null, 5_000)).toBeNull();
	});
});
