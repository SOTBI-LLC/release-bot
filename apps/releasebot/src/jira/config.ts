// Настройки автослияния по переходу Jira. Список репозиториев и адрес Jira задаёт только
// конфигурация Worker: код содержит один формат данных, но не сами значения.
export const JIRA_PROJECT_KEY = 'BH';
export const JIRA_TARGET_STATUS_ID = '10500';
export const JIRA_BASE_BRANCH = 'master';

// Верхняя граница размера группы: одна попытка сливает не больше десяти PR. Это ограничение
// реализации (в спецификации его нет), оно связано с бюджетом запросов и читаемостью карточки.
export const MAX_GROUP_PULLS = 10;

// Бюджет исходящих запросов на одно срабатывание alarm. Workers Free разрешает 50 подзапросов на вызов
// (включая Jira и Telegram), поэтому работа делится на сохраняемые шаги: исчерпав бюджет, попытка
// продолжается со следующего срабатывания, которое приходит через секунду. Запас сверх бюджета —
// на страницы пагинации, которые заранее не сосчитать.
export const SUBREQUEST_BUDGET = 40;
// На свежем alarm помещаются Jira (2), настройки и PR (2), по 20 страниц обоих API CI и PUT.
// Ещё пять запросов остаётся для Telegram.
export const MAX_API_REQUESTS = SUBREQUEST_BUDGET + 5;
export const MAX_EXTERNAL_REQUESTS = 50;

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
