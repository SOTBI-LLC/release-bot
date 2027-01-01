import type { Env } from '../env';

/** Кнопки Telegram доступны только пользователям из `TELEGRAM_ALLOWED_USER_IDS`. */
export function isAllowedUser(env: Pick<Env, 'TELEGRAM_ALLOWED_USER_IDS'>, userId: number): boolean {
	return env.TELEGRAM_ALLOWED_USER_IDS.split(',')
		.map((value) => value.trim())
		.filter(Boolean)
		.map(Number)
		.includes(userId);
}
