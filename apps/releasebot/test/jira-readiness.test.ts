import { describe, expect, it } from 'vitest';
import { evaluateCi, evaluateGroup, evaluatePull } from '../src/jira/readiness';
import type { CheckRun, CiVerdict, CommitStatus, PullReadinessInput } from '../src/jira/readiness';

const run = (id: number, name: string, status: string, conclusion: string | null = null): CheckRun => ({ id, name, status, conclusion });
const passed = (name = 'CI / build', id = 1) => run(id, name, 'completed', 'success');
const empty = { state: 'pending', totalCount: 0, statuses: [] as CommitStatus[] };
const status = (id: number, context: string, state: string): CommitStatus => ({ id, context, state, updatedAt: id });

describe('CI evaluation for the verified commit', () => {
	it('treats the absence of any data as unknown, not as success', () => {
		expect(evaluateCi([], empty)).toEqual({ state: 'unknown' });
	});

	it('accepts successful Actions with empty commit statuses', () => {
		expect(evaluateCi([passed(), run(2, 'CI / test', 'completed', 'success')], empty)).toEqual({ state: 'passed' });
	});

	it('ignores stale results and re-runs in favour of the latest run per name', () => {
		expect(evaluateCi([run(1, 'CI', 'completed', 'failure'), run(2, 'CI', 'completed', 'success')], empty)).toEqual({ state: 'passed' });
		expect(evaluateCi([run(1, 'CI', 'completed', 'success'), run(2, 'CI', 'completed', 'failure')], empty)).toEqual({ state: 'failed', detail: 'CI: failure' });
		expect(evaluateCi([run(1, 'CI', 'completed', 'success'), run(2, 'CI', 'completed', 'stale')], empty)).toEqual({ state: 'passed' });
	});

	it.each(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'])('treats conclusion %s as a failed check', (conclusion) => {
		expect(evaluateCi([run(1, 'CI', 'completed', conclusion)], empty)).toEqual({ state: 'failed', detail: `CI: ${conclusion}` });
	});

	it('sees running checks and pending statuses as running', () => {
		expect(evaluateCi([run(1, 'CI', 'in_progress')], empty)).toEqual({ state: 'running', detail: 'CI' });
		expect(evaluateCi([run(1, 'CI', 'queued')], empty)).toEqual({ state: 'running', detail: 'CI' });
		expect(evaluateCi([passed()], { ...empty, statuses: [status(1, 'coderabbit', 'pending')] })).toEqual({ state: 'running', detail: 'coderabbit' });
	});

	it('uses the latest status per context and failures of commit statuses', () => {
		const statuses = [status(1, 'coderabbit', 'failure'), status(2, 'coderabbit', 'success'), status(3, 'lint', 'error')];
		expect(evaluateCi([passed()], { state: 'success', totalCount: 3, statuses })).toEqual({ state: 'failed', detail: 'lint: error' });
		expect(evaluateCi([passed()], { state: 'success', totalCount: 2, statuses: statuses.slice(0, 2) })).toEqual({ state: 'passed' });
	});

	it.each(['skipped', 'neutral'])('does not treat conclusion %s as evidence of success', (conclusion) => {
		expect(evaluateCi([run(1, 'CI', 'completed', conclusion)], empty)).toEqual({ state: 'unknown' });
		expect(evaluateCi([passed(), run(2, 'CI / optional', 'completed', conclusion)], empty)).toEqual({ state: 'passed' });
	});

	it('honors the aggregate status when contexts exist, even if the visible page shows only successes', () => {
		const successes = Array.from({ length: 30 }, (_, index) => status(index + 1, `ctx-${index}`, 'success'));
		expect(evaluateCi([], { state: 'failure', totalCount: 31, statuses: successes })).toEqual({ state: 'failed', detail: 'сводный статус коммита: failure' });
		expect(evaluateCi([passed()], { state: 'failure', totalCount: 31, statuses: successes })).toEqual({ state: 'failed', detail: 'сводный статус коммита: failure' });
		expect(evaluateCi([], { state: 'pending', totalCount: 1, statuses: [] })).toEqual({ state: 'running', detail: 'сводный статус коммита: pending' });
		// Без контекстов сводный `pending` — не ожидание, а отсутствие данных.
		expect(evaluateCi([passed()], { ...empty, state: 'pending' })).toEqual({ state: 'passed' });
	});
});

describe('pull readiness', () => {
	const pull: PullReadinessInput['pull'] = { state: 'open', merged: false, draft: false, baseRef: 'master', repo: 'SOTBI-LLC/sotbisrv', headRepo: 'SOTBI-LLC/sotbisrv', mergeable: true, mergeableState: 'clean' };
	const verdict = (overrides: Partial<PullReadinessInput['pull']>, ci: CiVerdict = { state: 'passed' }, squashAllowed = true) => evaluatePull({ pull: { ...pull, ...overrides }, ci, squashAllowed });

	it('allows a clean pull without review or branch update requirements', () => {
		expect(verdict({ mergeableState: 'behind' })).toEqual({ state: 'ready' });
		expect(verdict({})).toEqual({ state: 'ready' });
	});

	it.each([
		[{ draft: true }, { state: 'blocked', reason: 'draft' }],
		[{ baseRef: 'develop' }, { state: 'blocked', reason: 'base_changed' }],
		[{ headRepo: 'someone-else/sotbisrv' }, { state: 'blocked', reason: 'fork' }],
		[{ headRepo: null }, { state: 'blocked', reason: 'fork' }],
		[{ merged: true }, { state: 'blocked', reason: 'closed' }],
		[{ state: 'closed' }, { state: 'blocked', reason: 'closed' }],
		[{ mergeable: false }, { state: 'blocked', reason: 'conflict' }],
		[{ mergeableState: 'dirty' }, { state: 'blocked', reason: 'conflict' }],
	] as const)('blocks %j', (overrides, expected) => {
		expect(verdict(overrides)).toMatchObject(expected);
	});

	it('blocks when squash is disabled or CI failed', () => {
		expect(verdict({}, { state: 'passed' }, false)).toMatchObject({ state: 'blocked', reason: 'squash_disabled' });
		expect(verdict({}, { state: 'failed', detail: 'CI: failure' })).toMatchObject({ state: 'blocked', reason: 'ci_failed', detail: 'CI: CI: failure' });
	});

	it.each([
		[{ state: 'running', detail: 'CI' }, 'ci_running'],
		[{ state: 'unknown' }, 'ci_unknown'],
	] as const)('waits for CI %j', (ci, reason) => {
		expect(verdict({}, ci)).toMatchObject({ state: 'waiting', reason });
	});

	it('waits while GitHub computes mergeability or rules require review', () => {
		expect(verdict({ mergeable: null })).toMatchObject({ state: 'waiting', reason: 'mergeability' });
		expect(verdict({ mergeableState: 'unknown' })).toMatchObject({ state: 'waiting', reason: 'mergeability' });
		expect(verdict({ mergeableState: 'blocked' })).toMatchObject({ state: 'waiting', reason: 'rules' });
		expect(verdict({ mergeableState: 'unstable' })).toMatchObject({ state: 'waiting', reason: 'unstable' });
	});

	it('prefers the blocking pull of a group over a waiting one', () => {
		const ready = { state: 'ready' } as const;
		const waiting = { state: 'waiting', reason: 'ci_running', detail: 'CI' } as const;
		const blocked = { state: 'blocked', reason: 'conflict', detail: 'конфликт с master' } as const;
		expect(evaluateGroup([ready, ready])).toEqual({ state: 'ready' });
		expect(evaluateGroup([ready, waiting])).toEqual({ state: 'waiting' });
		expect(evaluateGroup([waiting, blocked, ready])).toEqual(blocked);
	});
});

describe('CI evidence for the selected PR', () => {
	const job = { ...passed('build & push image / build'), app: { slug: 'github-actions' }, pull_requests: [{ number: 7 }] };
	it('accepts a reusable Actions build only for the linked PR', () => {
		expect(evaluateCi([job], empty, 7).state).toBe('passed');
		expect(evaluateCi([job], empty, 8).state).toBe('unknown');
		expect(evaluateCi([{ ...job, app: { slug: 'other' } }], empty, 7).state).toBe('unknown');
		expect(evaluateCi([{ ...job, pull_requests: [] }], empty, 7).state).toBe('unknown');
	});

	it('requires a CI signal alongside an auxiliary success', () => {
		const auxiliary = { state: 'success', totalCount: 1, statuses: [status(1, 'CodeRabbit', 'success')] };
		expect(evaluateCi([passed('Restart / Restart Dynamic')], auxiliary, 7).state).toBe('unknown');
		expect(evaluateCi([job], auxiliary, 7).state).toBe('passed');
	});
});
