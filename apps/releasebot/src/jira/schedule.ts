// Расписание попытки: проверка каждые две минуты, экспоненциальная задержка при временных
// ошибках GitHub и общий срок один час с начала попытки. Повторы не продлевают срок.
export const CHECK_INTERVAL_MS = 2 * 60 * 1000;
export const ATTEMPT_TTL_MS = 60 * 60 * 1000;
export const MAX_BACKOFF_MS = 30 * 60 * 1000;

/** Задержка после `failures` подряд временных ошибок; Retry-After источника учитывается, если он больше. */
export function backoffDelay(failures: number, retryAfterMs?: number | null): number {
	const exponential = Math.min(CHECK_INTERVAL_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
	return Math.min(ATTEMPT_TTL_MS, Math.max(exponential, retryAfterMs ?? 0));
}

/** Ближайшее срабатывание alarm: время следующей проверки, но не позже срока попытки. */
export function alarmTimeFor(nextCheckAt: number | null, deadline: number): number | null {
	if (nextCheckAt === null) return null;
	return Math.min(nextCheckAt, deadline);
}
