import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm } from 'cloudflare:test';
import { vi } from 'vitest';
import { getJiraMergeCoordinator } from '../src/storage/client';
import { transitionEvent } from './jira-history';
import { NOW, World, nextIssueId } from './jira-world';

/** Свежая задача (свой Durable Object), управляемые часы и имитация Jira/GitHub/Telegram. */
export function setup() {
	const issueId = nextIssueId();
	const world = new World().useFirstEntryHistory();
	world.issue.id = issueId;
	const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
	vi.spyOn(globalThis, 'fetch').mockImplementation(world.handle);
	const coordinator = getJiraMergeCoordinator(env, issueId);
	const alarm = () => runDurableObjectAlarm(coordinator);
	return {
		world,
		coordinator,
		alarm,
		clock,
		event: () => transitionEvent({ issueId }),
		advance: (ms: number) => clock.mockReturnValue(Date.now() + ms),
		status: () => coordinator.status(),
		messageId: () => world.messages[0]!.message_id,
	};
}

export type Harness = ReturnType<typeof setup>;

/** Проводит попытку до ожидания: webhook, подтверждение перехода, снимок группы из двух PR. */
export async function reachWaiting(h: Harness): Promise<void> {
	await h.coordinator.accept(h.event());
	await h.alarm();
}

/** Добавляет в историю Jira выход из Ready to PROD и повторный вход в текущее время. */
export function reenterStatus(h: Harness, exitId = '58992', reentryId = '59052'): void {
	h.world.history.push(
		{ id: exitId, created: Date.now() - 60_000, items: [{ field: 'status', fieldId: 'status', from: '10500', to: '10100' }] },
		{ id: reentryId, created: Date.now(), items: [{ field: 'status', fieldId: 'status', from: '10100', to: '10500' }] },
	);
}
