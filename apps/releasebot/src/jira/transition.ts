import { JIRA_PROJECT_KEY, JIRA_TARGET_STATUS_ID } from './config';
import type { JiraTransitionEvent } from './event';

// Правило выполняется сразу после перехода, но `issue.updated` и запись истории могут расходиться
// на доли секунды; большее расхождение означает, что событие относится к другому изменению.
export const TRANSITION_TIME_TOLERANCE_MS = 10_000;

export interface JiraIssueSnapshot {
	id: string;
	key: string;
	projectKey: string;
	statusId: string;
	statusName: string;
}

export interface JiraHistoryEntry {
	id: string;
	created: number;
	items: { field: string; fieldId?: string; from?: string | null; to?: string | null }[];
}

export interface JiraStatusChange {
	id: string;
	created: number;
	fromStatusId: string;
	toStatusId: string;
}

export type TransitionRejection = 'issue_mismatch' | 'other_project' | 'not_in_target_status' | 'no_status_change' | 'ambiguous' | 'event_not_latest_transition';

export type TransitionResolution = { ok: true; transitionId: string; transitionedAt: number } | { ok: false; reason: TransitionRejection };

function isStatusItem(item: JiraHistoryEntry['items'][number]): boolean {
	return item.field === 'status' || item.fieldId === 'status';
}

/**
 * Смены статуса из истории. Переход без смены статуса (`from === to`, например повторный
 * "deployed to dev") не является согласованием и не создаёт выход из целевого статуса.
 */
export function toStatusChanges(history: JiraHistoryEntry[]): JiraStatusChange[] {
	const changes: JiraStatusChange[] = [];
	for (const entry of history) {
		for (const item of entry.items) {
			if (!isStatusItem(item)) continue;
			const from = item.from ?? '';
			const to = item.to ?? '';
			if (from === to) continue;
			changes.push({ id: entry.id, created: entry.created, fromStatusId: from, toStatusId: to });
		}
	}
	return changes.sort((a, b) => a.created - b.created || Number(a.id) - Number(b.id));
}

/** Последняя смена статуса задачи; неоднозначность (одинаковые время и номер) не позволяет выбрать одну. */
export function latestStatusChange(history: JiraHistoryEntry[]): JiraStatusChange | TransitionRejection {
	const changes = toStatusChanges(history);
	const latest = changes.at(-1);
	if (!latest) return 'no_status_change';
	const sameMoment = changes.filter((change) => change.created === latest.created && Number(change.id) === Number(latest.id));
	return sameMoment.length === 1 ? latest : 'ambiguous';
}

/**
 * Доказывает, что событие описывает актуальный переход задачи в целевой статус: задача та же,
 * проект тот же, она всё ещё в целевом статусе и последняя смена её статуса — это переход
 * из другого статуса, совпадающий с событием. Без ID записи истории событие сопоставляется
 * по исходному статусу и времени с допуском, причём кандидат во всём интервале должен быть
 * единственным: два входа из одного статуса за 10 секунд не различить, и автоматическое
 * согласование такого события не подтверждается.
 */
export function resolveTransition(
	issue: JiraIssueSnapshot,
	history: JiraHistoryEntry[],
	event: Pick<JiraTransitionEvent, 'issueId' | 'issueKey' | 'fromStatusId' | 'transitionedAt' | 'changelogId'>,
): TransitionResolution {
	if (issue.id !== event.issueId || issue.key.toUpperCase() !== event.issueKey.toUpperCase()) {
		return { ok: false, reason: 'issue_mismatch' };
	}
	if (issue.projectKey !== JIRA_PROJECT_KEY) return { ok: false, reason: 'other_project' };
	if (issue.statusId !== JIRA_TARGET_STATUS_ID) return { ok: false, reason: 'not_in_target_status' };

	const latest = latestStatusChange(history);
	if (typeof latest === 'string') return { ok: false, reason: latest };
	if (latest.toStatusId !== JIRA_TARGET_STATUS_ID) return { ok: false, reason: 'not_in_target_status' };

	if (event.changelogId) {
		if (latest.id !== event.changelogId) return { ok: false, reason: 'event_not_latest_transition' };
		return { ok: true, transitionId: latest.id, transitionedAt: latest.created };
	}
	const candidates = toStatusChanges(history).filter(
		(change) =>
			change.toStatusId === JIRA_TARGET_STATUS_ID &&
			change.fromStatusId === event.fromStatusId &&
			Math.abs(change.created - event.transitionedAt) <= TRANSITION_TIME_TOLERANCE_MS,
	);
	if (candidates.length > 1) return { ok: false, reason: 'ambiguous' };
	if (candidates.length === 0 || candidates[0]!.id !== latest.id) return { ok: false, reason: 'event_not_latest_transition' };
	return { ok: true, transitionId: latest.id, transitionedAt: latest.created };
}

/** Повторная сверка известного перехода: он всё ещё последняя смена статуса, задача не покидала целевой статус. */
export function isTransitionCurrent(
	issue: JiraIssueSnapshot,
	history: JiraHistoryEntry[],
	transitionId: string,
	expected?: Pick<JiraTransitionEvent, 'issueId' | 'issueKey'>,
): boolean {
	return resolveTransition(issue, history, {
		issueId: expected?.issueId ?? issue.id,
		issueKey: expected?.issueKey ?? issue.key,
		fromStatusId: '',
		transitionedAt: 0,
		changelogId: transitionId,
	}).ok;
}
