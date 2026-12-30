// Настройки автослияния по переходу Jira. Список репозиториев и адрес Jira задаёт только
// конфигурация Worker: код содержит один формат данных, но не сами значения.
export const JIRA_PROJECT_KEY = 'BH';
export const JIRA_TARGET_STATUS_ID = '10500';
export const JIRA_BASE_BRANCH = 'master';

// Один раунд проверки укладывается в бюджет subrequest Free-плана (50 на вызов) только при
// ограниченном размере группы: 2 запроса Jira + список PR + 2 запроса на PR + карточка.
export const MAX_GROUP_PULLS = 10;

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_REPOSITORIES = 50;

export type RepositoryConfigError = 'repositories_missing' | 'repository_invalid' | 'repository_duplicate' | 'too_many_repositories';

export class JiraMergeConfigError extends Error {
	readonly code: RepositoryConfigError;

	constructor(code: RepositoryConfigError, value: string) {
		super(`${code}: ${value}`);
		this.code = code;
	}
}

function validateRepository(value: string): void {
	const [owner, name, ...rest] = value.split('/');
	if (!owner || !name || rest.length > 0 || !REPOSITORY_PATTERN.test(value)) {
		throw new JiraMergeConfigError('repository_invalid', value);
	}
}

/** Список полных имён `owner/name` через запятую. Пустой или ошибочный список — отказ, не пустая группа. */
export function parseRepositories(value: string | undefined): string[] {
	if (value === undefined || value.trim() === '') throw new JiraMergeConfigError('repositories_missing', String(value));
	const repositories = value.split(',').map((item) => item.trim());
	for (const repository of repositories) {
		if (repository === '') throw new JiraMergeConfigError('repository_invalid', 'empty item');
		validateRepository(repository);
	}
	if (repositories.length > MAX_REPOSITORIES) throw new JiraMergeConfigError('too_many_repositories', String(repositories.length));
	const unique = new Map<string, string>();
	for (const repository of repositories) {
		const folded = repository.toLowerCase();
		if (unique.has(folded)) throw new JiraMergeConfigError('repository_duplicate', repository);
		unique.set(folded, repository);
	}
	return repositories;
}

/** Версия области поиска: сохраняется в попытке, чтобы изменение списка отменяло ожидание. */
export function repositoriesScope(repositories: string[]): string {
	return [...repositories].sort().join(',');
}

/** Автослияние включено только явным `true`; любое другое значение выключает его. */
export function isJiraMergeEnabled(value: string | undefined): boolean {
	return value === 'true';
}
