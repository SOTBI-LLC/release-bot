// Одна карточка на попытку в чате релизов: задача, ссылки и состояние PR, причина остановки
// или время следующей проверки. Рендеринг чистый, без Telegram API, чтобы сверять его тестами.
export type CardPhase = 'verifying' | 'discovering' | 'waiting' | 'merging' | 'succeeded' | 'partial' | 'failed' | 'unconfirmed' | 'blocked' | 'cancelled' | 'expired';

export type CardPullStatus = 'pending' | 'ready' | 'waiting' | 'blocked' | 'merging' | 'merged' | 'failed' | 'unconfirmed' | 'skipped';

export interface CardPull {
	repo: string;
	number: number;
	headRef: string;
	headSha: string;
	title: string;
	status: CardPullStatus;
	detail: string | null;
}

export interface CardView {
	issueId: string;
	issueKey: string;
	jiraBaseUrl: string;
	generation: number;
	phase: CardPhase;
	reason: string | null;
	note: string | null;
	deadline: number;
	nextCheckAt: number | null;
	pulls: CardPull[];
	retryable: boolean;
	cancellable: boolean;
}

export interface CardButton {
	text: string;
	data: string;
}

export interface RenderedCard {
	text: string;
	buttons: CardButton[];
	hash: string;
}

export const CALLBACK_PREFIX = 'jm';
const MOSCOW_TIME = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
/** Telegram принимает до 4096 символов в сообщении; карточка укладывается в меньший бюджет с запасом. */
export const CARD_TEXT_LIMIT = 4096;
const CARD_TEXT_BUDGET = 3500;
/** Минимум на один PR: номер, статус, ссылка и разделители; ветка и пояснение — только в остаток. */
const MIN_PULL_ROOM = 140;
const MAX_BRANCH_LENGTH = 60;
const MAX_DETAIL_LENGTH = 240;
const MAX_NOTE_LENGTH = 300;

/** Укороченная строка с многоточием: пояснения обрезаются, а не теряются вместе с карточкой. */
function clip(value: string, max: number): string {
	if (value.length <= max) return value;
	return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

const REASON_TEXT: Record<string, string> = {
	no_pulls: 'открытых PR с ключом задачи не найдено',
	search_incomplete: 'не удалось получить полный список PR',
	too_many_pulls: 'слишком много PR для одной попытки',
	draft: 'в группе есть черновик',
	fork: 'есть PR из форка',
	base_changed: 'PR переведён на другую базовую ветку',
	closed: 'PR закрыт',
	conflict: 'есть конфликт с master',
	ci_failed: 'CI не прошёл',
	squash_disabled: 'squash запрещён настройками репозитория',
	group_changed: 'состав группы или версии кода изменились',
	jira_left_status: 'задача покинула Ready to PROD',
	jira_unavailable: 'Jira недоступна, переход не подтверждён',
	not_confirmed: 'переход не подтверждён историей Jira',
	scope_changed: 'изменился список репозиториев',
	github_error: 'ошибка чтения GitHub',
	disabled: 'автослияние выключено',
	precondition: 'PR изменился перед запросом слияния',
	merge_rejected: 'GitHub отклонил запрос слияния',
	merge_unconfirmed: 'результат запроса слияния не подтверждён',
	github_unavailable: 'GitHub недоступен',
	user: 'отменено пользователем',
	superseded: 'заменена новой попыткой',
	duplicate_transition: 'этот переход уже обработан другой попыткой',
	configuration: 'конфигурация автослияции недоступна',
};

const PULL_STATUS_TEXT: Record<CardPullStatus, string> = {
	pending: 'ожидает проверки',
	ready: 'готов к слиянию',
	waiting: '⏳ ожидает',
	blocked: '⛔ заблокирован',
	merging: '🔀 слияние…',
	merged: '✅ слит (squash)',
	failed: '❌ не слит',
	unconfirmed: '❓ результат не подтверждён',
	skipped: '⏭ пропущен',
};

export function reasonText(reason: string | null): string {
	if (reason === null) return '';
	return REASON_TEXT[reason] ?? reason;
}

export function pullReference(pull: Pick<CardPull, 'repo' | 'number'>): string {
	return `${pull.repo.split('/').at(-1)}#${pull.number}`;
}

export function pullUrl(repo: string, number: number): string {
	return `https://github.com/${repo}/pull/${number}`;
}

function time(timestamp: number): string {
	return MOSCOW_TIME.format(timestamp);
}

function header(view: CardView): string {
	switch (view.phase) {
		case 'verifying':
			return '🔍 Проверяем переход в Jira…';
		case 'discovering':
			return '🔎 Ищем PR по ключу задачи…';
		case 'waiting':
			return `⏳ Ожидание готовности группы · следующая проверка ${time(view.nextCheckAt ?? view.deadline)} МСК`;
		case 'merging':
			return '🔀 Слияние…';
		case 'succeeded':
			return '✅ Все PR слиты (squash). Выкладка — вручную через уведомления о сборке.';
		case 'partial':
			return '⚠️ Слияние выполнено частично. Остальные PR и дальнейшие действия — вручную.';
		case 'unconfirmed':
			return '❓ Результат слияния не подтверждён. Проверьте GitHub вручную.';
		case 'failed':
			return '❌ Слияние не выполнено.';
		case 'blocked':
			return '⛔ Остановлено до слияний.';
		case 'cancelled':
			return '⏹ Ожидание отменено.';
		case 'expired':
			return '⌛ Истёк час ожидания, слияние не начато.';
	}
}

function footer(view: CardView): string[] {
	const lines: string[] = [];
	const stopped = view.phase === 'partial' || view.phase === 'failed' || view.phase === 'unconfirmed';
	if (view.phase === 'blocked' || view.phase === 'cancelled' || stopped) {
		const reason = reasonText(view.reason);
		if (reason) lines.push(`Причина: ${reason}${view.note ? `. ${clip(view.note, MAX_NOTE_LENGTH)}` : ''}`);
	}
	if (stopped) {
		const merged = view.pulls.filter((pull) => pull.status === 'merged').length;
		const unconfirmed = view.pulls.filter((pull) => pull.status === 'unconfirmed').length;
		lines.push(`Подтверждено слияний: ${merged} из ${view.pulls.length}.`);
		if (unconfirmed > 0) lines.push(`Не подтверждено результатов: ${unconfirmed}. Проверьте состояние PR в GitHub.`);
	}
	if (view.phase === 'waiting' || view.phase === 'discovering' || view.phase === 'verifying') {
		lines.push(`Срок ожидания до ${time(view.deadline)} МСК.`);
	}
	return lines;
}

function hash(text: string, buttons: CardButton[]): string {
	let value = 5381;
	for (const char of text + buttons.map((button) => button.data).join('|')) value = ((value << 5) + value + char.charCodeAt(0)) | 0;
	return (value >>> 0).toString(16);
}

/** Две строки PR в отведённом числе символов: номер, статус и ссылка обязательны, ветка и пояснение сокращаются. */
function pullLines(pull: CardPull, room: number): string[] {
	const link = `  ${pullUrl(pull.repo, pull.number)}`;
	const reference = pullReference(pull);
	const status = PULL_STATUS_TEXT[pull.status];
	const spare = Math.max(0, room - (`• ${reference} — ${status}`.length + link.length + 2));
	const branch = spare >= 10 ? ` (${clip(pull.headRef, Math.min(MAX_BRANCH_LENGTH, spare - 7))})` : '';
	const detail =
		pull.detail && spare - branch.length >= 10 ? `: ${clip(pull.detail, Math.min(MAX_DETAIL_LENGTH, spare - branch.length - 2))}` : '';
	return [`• ${reference}${branch} — ${status}${detail}`, link];
}

/**
 * Карточка целиком укладывается в бюджет символов Telegram: заголовок, причина и итог не сокращаются,
 * а длинные имена веток и пояснения CI обрезаются, чтобы сообщение (в том числе редактирование) не было отклонено.
 */
export function renderCard(view: CardView): RenderedCard {
	const head = [`🔧 ${view.issueKey} · попытка №${view.generation}`, `Jira: ${view.jiraBaseUrl}/browse/${view.issueKey}`, '', header(view)];
	const tail = footer(view).map((line) => `\n${line}`);
	const available = CARD_TEXT_BUDGET - head.join('\n').length - tail.join('').length - 32;
	const shown = Math.min(view.pulls.length, Math.max(1, Math.floor(available / MIN_PULL_ROOM)));
	const room = view.pulls.length > 0 ? Math.floor(available / shown) : 0;
	const lines = [...head];
	if (view.pulls.length > 0) {
		lines.push('', 'PR:');
		for (const pull of view.pulls.slice(0, shown)) lines.push(...pullLines(pull, room));
		if (view.pulls.length > shown) lines.push(`…ещё ${view.pulls.length - shown} PR`);
	}
	lines.push(...tail);
	const buttons: CardButton[] = [];
	if (view.cancellable) buttons.push({ text: 'Cancel', data: callbackData('cancel', view.issueId, view.generation) });
	if (view.retryable) buttons.push({ text: 'Retry', data: callbackData('retry', view.issueId, view.generation) });
	const text = lines.join('\n').trimEnd();
	return { text, buttons, hash: hash(text, buttons) };
}

export interface JiraMergeCommand {
	action: 'cancel' | 'retry';
	issueId: string;
	generation: number;
}

const COMMAND_PATTERN = /^jm:(cancel|retry):(\d{1,12}):(\d{1,9})$/;

export function callbackData(action: JiraMergeCommand['action'], issueId: string, generation: number): string {
	return `${CALLBACK_PREFIX}:${action}:${issueId}:${generation}`;
}

export function parseJiraMergeCallback(data: string): JiraMergeCommand | null {
	const match = data.match(COMMAND_PATTERN);
	if (!match) return null;
	return { action: match[1] === 'cancel' ? 'cancel' : 'retry', issueId: match[2], generation: Number(match[3]) };
}
