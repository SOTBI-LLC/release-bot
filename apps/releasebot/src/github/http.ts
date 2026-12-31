// Общий доступ к GitHub REST API для автослияния по Jira. Токен отдельный от запуска workflow,
// а общие ошибки классифицируются без тел ответов, чтобы не попадали в журнал секреты и чужой текст.
import { requirePublicHttpUrl } from '../urlPolicy';

export const GITHUB_USER_AGENT = 'releasebot/0.0.1';
export const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 15_000;

/** Счётчик исходящих запросов в пределах одного запуска: работа делится по бюджету подзапросов. */
export class RequestBudgetExceeded extends Error {}
export type RequestHooks = { onRequest?: () => void };

export type GithubFailure =
	| { kind: 'transient'; code: string; retryAfterMs: number | null }
	| { kind: 'permanent'; code: string; status: number | null };

export class GithubApiError extends Error {
	readonly failure: GithubFailure;

	constructor(failure: GithubFailure) {
		super(failure.code);
		this.failure = failure;
	}
}

export function isGithubApiError(error: unknown): error is GithubApiError {
	return error instanceof GithubApiError;
}

export type GithubEnv = { GITHUB_API_BASE_URL: string };

/** Любая непонятная ошибка считается временной: повторять чтение безопасно, мутации защищены отдельно. */
export function githubFailure(error: unknown): GithubFailure {
	if (error instanceof RequestBudgetExceeded) throw error;
	return isGithubApiError(error) ? error.failure : { kind: 'transient', code: 'github_unknown', retryAfterMs: null };
}

function retryAfterMs(response: Response): number | null {
	const retryAfter = response.headers.get('Retry-After');
	if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
	const remaining = response.headers.get('X-RateLimit-Remaining');
	const reset = response.headers.get('X-RateLimit-Reset');
	if (remaining === '0' && reset !== null && /^\d+$/.test(reset)) {
		return Math.max(0, Number(reset) * 1000 - Date.now());
	}
	return null;
}

/**
 * Исчерпание лимита GitHub приходит как 429 либо как 403 с заголовками `Retry-After` или
 * исчерпанным `X-RateLimit-Remaining`; это временный отказ. 403 без таких признаков — отсутствие прав.
 */
function isRateLimited(response: Response): boolean {
	if (response.status === 429) return true;
	return response.status === 403 && (response.headers.get('Retry-After') !== null || response.headers.get('X-RateLimit-Remaining') === '0');
}

/** Выполняет запрос и возвращает ответ 2xx; сетевые сбои, лимит, 429 и 5xx — временные ошибки. */
export async function githubRequest(
	env: GithubEnv,
	token: string,
	path: string,
	init: { method?: 'GET' | 'PUT'; body?: unknown } = {},
	hooks: RequestHooks = {},
): Promise<Response> {
	if (!token) throw new GithubApiError({ kind: 'permanent', code: 'github_token_missing', status: null });
	const method = init.method ?? 'GET';
	// Адрес API приходит из конфигурации, но проверяется перед каждым запросом, а не доверяется слепо.
	let base: string;
	try {
		base = requirePublicHttpUrl(env.GITHUB_API_BASE_URL).toString().replace(/\/+$/, '');
	} catch {
		throw new GithubApiError({ kind: 'permanent', code: 'github_url_not_allowed', status: null });
	}
	let response: Response;
	hooks.onRequest?.();
	try {
		response = await fetch(`${base}${path}`, {
			method,
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
				'User-Agent': GITHUB_USER_AGENT,
				'X-GitHub-Api-Version': GITHUB_API_VERSION,
			},
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		throw new GithubApiError({ kind: 'transient', code: 'github_network', retryAfterMs: null });
	}
	if (isRateLimited(response) || response.status >= 500) {
		await response.body?.cancel();
		throw new GithubApiError({ kind: 'transient', code: `github_${response.status}`, retryAfterMs: retryAfterMs(response) });
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new GithubApiError({ kind: 'permanent', code: `github_${response.status}`, status: response.status });
	}
	return response;
}
