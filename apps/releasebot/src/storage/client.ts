import type { Env } from '../env';

export function getReleaseStore(env: Pick<Env, 'RELEASE_STORE'>) {
	const id = env.RELEASE_STORE.idFromName('global');
	return env.RELEASE_STORE.get(id);
}

/** Один координатор на задачу Jira по её стабильному числовому ID. */
export function getJiraMergeCoordinator(env: Pick<Env, 'JIRA_MERGE_COORDINATOR'>, issueId: string) {
	return env.JIRA_MERGE_COORDINATOR.getByName(issueId);
}
