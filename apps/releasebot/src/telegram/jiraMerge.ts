// Доставка карточки попытки в чат релизов через Telegram Bot API. Ошибки классифицируются
// локальными кодами: описания Telegram могут содержать токен или чужой текст.
import { InlineKeyboard } from 'grammy';
import { Api, GrammyError, HttpError } from 'grammy/web';
import type { Context } from 'grammy';
import type { Env } from '../env';
import { parseJiraMergeCallback } from '../jira/card';
import { getJiraMergeCoordinator } from '../storage/client';
import { isAllowedUser } from './access';

export type CardDelivery =
	| { ok: true; messageId: number }
	| { ok: false; retry: boolean; code: string };

type TelegramEnv = Pick<Env, 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_CHAT_ID'>;

function keyboard(buttons: { text: string; data: string }[]): InlineKeyboard {
	return InlineKeyboard.from(buttons.map((button) => [{ text: button.text, callback_data: button.data }]));
}

function classify(error: unknown): CardDelivery {
	if (error instanceof GrammyError) {
		if (error.error_code === 400 && /message is not modified/i.test(error.description ?? '')) {
			return { ok: false, retry: false, code: 'not_modified' };
		}
		return { ok: false, retry: error.error_code === 429 || error.error_code >= 500, code: `telegram_${error.error_code}` };
	}
	if (error instanceof HttpError) return { ok: false, retry: true, code: 'telegram_transport' };
	return { ok: false, retry: true, code: 'telegram_unknown' };
}

export async function sendCard(env: TelegramEnv, text: string, buttons: { text: string; data: string }[]): Promise<CardDelivery> {
	try {
		const message = await new Api(env.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 10 }).sendMessage(env.TELEGRAM_CHAT_ID, text, {
			link_preview_options: { is_disabled: true },
			reply_markup: keyboard(buttons),
		});
		return Number.isSafeInteger(message.message_id) ? { ok: true, messageId: message.message_id } : { ok: false, retry: true, code: 'telegram_invalid_response' };
	} catch (error) {
		return classify(error);
	}
}

export async function editCard(
	env: TelegramEnv,
	messageId: number,
	text: string,
	buttons: { text: string; data: string }[],
): Promise<CardDelivery> {
	try {
		await new Api(env.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 10 }).editMessageText(env.TELEGRAM_CHAT_ID, messageId, text, {
			link_preview_options: { is_disabled: true },
			reply_markup: keyboard(buttons),
		});
		return { ok: true, messageId };
	} catch (error) {
		return classify(error);
	}
}

const RESULT_TEXT: Record<string, string> = {
	cancelled: 'Ожидание отменено',
	retry_scheduled: 'Запущена новая попытка',
	stale_generation: 'Кнопка относится к старой попытке',
	wrong_message: 'Сообщение не относится к этой попытке',
	wrong_phase: 'Действие недоступно на этом этапе',
	disabled: 'Автослияние выключено',
	configuration: 'Конфигурация автослияния недоступна',
	jira_unavailable: 'Jira недоступна: повторите позже',
	not_confirmed: 'Задача больше не в Ready to PROD либо переход не подтверждён',
};

export interface MergeCommandResult {
	applied: boolean;
	code: string;
	generation?: number;
}

/** Обработка Cancel/Retry: проверка пользователя, чата и сообщения, затем быстрая команда координатору. */
export async function handleJiraMergeCallback(ctx: Context, env: Env): Promise<void> {
	const query = ctx.callbackQuery!;
	if (!isAllowedUser(env, query.from.id)) {
		await ctx.answerCallbackQuery({ text: 'You are not allowed to manage merges', show_alert: true });
		return;
	}
	const command = parseJiraMergeCallback(query.data ?? '');
	const messageId = query.message?.message_id;
	const chatId = query.message?.chat.id;
	if (!command || messageId === undefined || chatId === undefined) {
		await ctx.answerCallbackQuery({ text: 'Bad callback data', show_alert: true });
		return;
	}
	if (String(chatId) !== env.TELEGRAM_CHAT_ID) {
		await ctx.answerCallbackQuery({ text: 'This chat cannot manage merges', show_alert: true });
		return;
	}

	let result: MergeCommandResult;
	try {
		const coordinator = getJiraMergeCoordinator(env, command.issueId);
		const payload = { generation: command.generation, messageId };
		result = command.action === 'cancel' ? await coordinator.cancel(payload) : await coordinator.retry(payload);
	} catch {
		console.error('jira merge command failed', { action: command.action });
		await ctx.answerCallbackQuery({ text: 'Command failed, try again later', show_alert: true });
		return;
	}
	await ctx.answerCallbackQuery({ text: RESULT_TEXT[result.code] ?? result.code, show_alert: !result.applied });
}
