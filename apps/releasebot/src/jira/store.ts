// Доступ к SQLite координатора: каждый запрос — литеральный текст с позиционными `?`-биндингами,
// значения никогда не попадают в текст запроса. Логика фаз находится в coordinator.ts.
// Состояние попытки разнесено по трём таблицам: расписание, итог и карточка Telegram.
import type { HistoryCursor } from './client';
import type { CardPhase, CardPullStatus } from './card';

/** Стадии ожидания: раунд начинается сверкой Jira и списка, затем оценивается CI, затем — финальная сверка. */
export type WaitStage = 'recheck' | 'evaluate' | 'pre_merge';

export interface AttemptRow {
	roundAt: number | null;
	generation: number;
	transitionId: string | null;
	transitionedAt: number;
	fromStatusId: string;
	changelogId: string | null;
	issueId: string;
	issueKey: string;
	startedAt: number;
	deadline: number;
	nextCheckAt: number | null;
	scope: string;
	phase: CardPhase;
	/** Стадия внутри waiting; для discovering курсор — число уже обойдённых репозиториев. */
	stage: WaitStage;
	cursor: number;
	reason: string | null;
	note: string | null;
	failures: number;
	cardMessageId: number | null;
	cardStatus: 'none' | 'sent' | 'failed';
	cardAttempts: number;
	cardHash: string | null;
	/** Отложенная доставка карточки: время повтора и число подряд неудачных редактирований. */
	cardRetryAt: number | null;
	cardEditFailures: number;
	mergesStartedAt: number | null;
	finishedAt: number | null;
	createdBy: 'webhook' | 'retry';
}

// Строки описаны типами-алиасами: они удовлетворяют Record<string, SqlStorageValue> для sql.exec<T>.
export type PullRow = {
	generation: number;
	repo: string;
	number: number;
	headRef: string;
	headSha: string;
	title: string;
	status: CardPullStatus;
	detail: string | null;
	intentAt: number | null;
	resultAt: number | null;
	resultCode: string | null;
};

export interface NewAttempt {
	issueId: string;
	issueKey: string;
	generation: number;
	/** Попытка, с карточки которой нажат Retry; null — попытка создана webhook. */
	retriedFrom: number | null;
	transitionedAt: number;
	fromStatusId: string;
	changelogId: string | null;
	startedAt: number;
	deadline: number;
	scope: string;
	createdBy: 'webhook' | 'retry';
}

// Тип-алиас, а не interface: sql.exec<T> требует индексной сигнатуры Record<string, SqlStorageValue>.
export type NewPull = {
	repo: string;
	number: number;
	headRef: string;
	headSha: string;
	title: string;
};

type AttemptRecord = {
	issue_id: string;
	issue_key: string;
	round_at: number | null;
	generation: number;
	transition_id: string | null;
	transitioned_at: number;
	from_status_id: string;
	changelog_id: string | null;
	started_at: number;
	deadline: number;
	next_check_at: number | null;
	scope: string;
	phase: string;
	failures: number;
	created_by: string;
	stage: string;
	cursor: number;
};

type ResultRecord = {
	reason: string | null;
	note: string | null;
	merges_started_at: number | null;
	finished_at: number | null;
};

type CardRecord = {
	message_id: number | null;
	status: string;
	attempts: number;
	hash: string | null;
	retry_at: number | null;
	edit_failures: number;
};

export interface Redelivery {
	generation: number;
	outcome: string | null;
}

export class CoordinatorStore {
	private readonly sql: SqlStorage;

	constructor(storage: DurableObjectStorage) {
		this.sql = storage.sql;
	}

	initialize(): void {
		this.sql.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), issue_id TEXT NOT NULL, issue_key TEXT NOT NULL)');
		this.sql.exec("INSERT OR IGNORE INTO state(id, issue_id, issue_key) VALUES (1, '', '')");
		this.sql.exec('CREATE TABLE IF NOT EXISTS events (event_key TEXT PRIMARY KEY, issue_id TEXT NOT NULL, issue_key TEXT NOT NULL, transitioned_at INTEGER NOT NULL, from_status_id TEXT NOT NULL, to_status_id TEXT NOT NULL, received_at INTEGER NOT NULL, generation INTEGER NOT NULL, outcome TEXT)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS transitions (transition_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, transitioned_at INTEGER NOT NULL)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS attempts (generation INTEGER PRIMARY KEY, transition_id TEXT, transitioned_at INTEGER NOT NULL, from_status_id TEXT NOT NULL, changelog_id TEXT, started_at INTEGER NOT NULL, deadline INTEGER NOT NULL, next_check_at INTEGER, scope TEXT NOT NULL, phase TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS attempt_results (generation INTEGER PRIMARY KEY, reason TEXT, note TEXT, merges_started_at INTEGER, finished_at INTEGER)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS attempt_cards (generation INTEGER PRIMARY KEY, message_id INTEGER, status TEXT NOT NULL, attempts INTEGER NOT NULL, hash TEXT)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS pulls (generation INTEGER NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, head_ref TEXT NOT NULL, head_sha TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, intent_at INTEGER, result_at INTEGER, result_code TEXT, PRIMARY KEY (generation, repo, number))');
		this.sql.exec('CREATE TABLE IF NOT EXISTS repositories (generation INTEGER NOT NULL, repo TEXT NOT NULL, squash_allowed INTEGER NOT NULL, PRIMARY KEY (generation, repo))');
		this.sql.exec('CREATE TABLE IF NOT EXISTS observed_pulls (generation INTEGER NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, head_ref TEXT NOT NULL, head_sha TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY (generation, repo, number))');
		// Более поздние колонки добавляются в существующие таблицы тем же путём, что и в новые.
		if (!this.eventColumns().includes('changelog_id')) this.sql.exec('ALTER TABLE events ADD COLUMN changelog_id TEXT');
		if (!this.attemptColumns().includes('stage')) this.sql.exec("ALTER TABLE attempts ADD COLUMN stage TEXT NOT NULL DEFAULT 'recheck'");
		if (!this.attemptColumns().includes('cursor')) this.sql.exec('ALTER TABLE attempts ADD COLUMN cursor INTEGER NOT NULL DEFAULT 0');
		if (!this.attemptColumns().includes('issue_id')) this.sql.exec('ALTER TABLE attempts ADD COLUMN issue_id TEXT');
		this.sql.exec('UPDATE attempts SET issue_id = (SELECT issue_id FROM state WHERE id = 1) WHERE issue_id IS NULL');
		if (!this.attemptColumns().includes('issue_key')) {
			this.sql.exec('ALTER TABLE attempts ADD COLUMN issue_key TEXT');
		}
		this.sql.exec('UPDATE attempts SET issue_key = COALESCE((SELECT issue_key FROM events WHERE events.generation = attempts.generation LIMIT 1), (SELECT issue_key FROM state WHERE id = 1)) WHERE issue_key IS NULL');
		if (!this.attemptColumns().includes('history_cursor')) this.sql.exec('ALTER TABLE attempts ADD COLUMN history_cursor TEXT');
		if (!this.attemptColumns().includes('round_at')) this.sql.exec('ALTER TABLE attempts ADD COLUMN round_at INTEGER');
		if (!this.attemptColumns().includes('retried_from')) this.sql.exec('ALTER TABLE attempts ADD COLUMN retried_from INTEGER');
		if (!this.cardColumns().includes('retry_at')) this.sql.exec('ALTER TABLE attempt_cards ADD COLUMN retry_at INTEGER');
		if (!this.cardColumns().includes('edit_failures')) {
			this.sql.exec('ALTER TABLE attempt_cards ADD COLUMN edit_failures INTEGER NOT NULL DEFAULT 0');
		}
	}

	private attemptColumns(): string[] {
		return this.sql.exec<{ name: string }>('PRAGMA table_info(attempts)').toArray().map((row) => row.name);
	}

	private eventColumns(): string[] {
		return this.sql.exec<{ name: string }>('PRAGMA table_info(events)').toArray().map((row) => row.name);
	}

	private cardColumns(): string[] {
		return this.sql.exec<{ name: string }>('PRAGMA table_info(attempt_cards)').toArray().map((row) => row.name);
	}

	state(): { issueId: string; issueKey: string } {
		return this.sql.exec<{ issueId: string; issueKey: string }>('SELECT issue_id AS issueId, issue_key AS issueKey FROM state WHERE id = 1').one();
	}

	setIssue(issueId: string, issueKey: string): void {
		this.sql.exec('UPDATE state SET issue_id = ?, issue_key = ? WHERE id = 1', issueId, issueKey);
	}

	/** Возвращает false, когда событие с таким ключом уже было принято. */
	insertEvent(key: string, issueId: string, issueKey: string, transitionedAt: number, fromStatusId: string, toStatusId: string, changelogId: string | null, receivedAt: number): boolean {
		return this.sql.exec('INSERT OR IGNORE INTO events(event_key, issue_id, issue_key, transitioned_at, from_status_id, to_status_id, changelog_id, received_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)', key, issueId, issueKey, transitionedAt, fromStatusId, toStatusId, changelogId, receivedAt).rowsWritten > 0;
	}

	/**
	 * Повторная доставка того же перехода: та же задача, те же статусы, время в пределах допуска
	 * либо совпадающий ID записи истории. Время smart value может расходиться на секунды.
	 */
	redelivery(issueId: string, fromStatusId: string, toStatusId: string, transitionedAt: number, toleranceMs: number, changelogId: string | null): Redelivery | null {
		return this.sql
			.exec<{ generation: number; outcome: string | null }>(
				'SELECT generation, outcome FROM events WHERE issue_id = ? AND CASE WHEN ? IS NOT NULL AND changelog_id IS NOT NULL THEN changelog_id = ? ELSE from_status_id = ? AND to_status_id = ? AND ABS(transitioned_at - ?) <= ? END LIMIT 1',
				issueId, changelogId, changelogId, fromStatusId, toStatusId, transitionedAt, toleranceMs,
			)
			.toArray()[0];
	}

	assignEvent(key: string, generation: number): void {
		this.sql.exec('UPDATE events SET generation = ? WHERE event_key = ?', generation, key);
	}

	markEventDuplicate(generation: number): void {
		this.sql.exec("UPDATE events SET outcome = 'duplicate' WHERE generation = ?", generation);
	}

	latestGeneration(): number {
		return this.sql.exec<{ generation: number | null }>('SELECT MAX(generation) AS generation FROM attempts').one().generation ?? 0;
	}

	/** Последняя попытка с подтверждённым переходом: неподтверждённая новая попытка не отменяет кнопки предыдущей. */
	latestConfirmedGeneration(): number {
		return this.sql.exec<{ generation: number | null }>('SELECT MAX(generation) AS generation FROM attempts WHERE transition_id IS NOT NULL').one().generation ?? 0;
	}

	attempt(generation: number): AttemptRow | undefined {
		const record = this.sql.exec<AttemptRecord>('SELECT * FROM attempts WHERE generation = ?', generation).toArray()[0];
		if (!record) return undefined;
		const result = this.sql.exec<ResultRecord>('SELECT * FROM attempt_results WHERE generation = ?', generation).toArray()[0];
		const card = this.sql.exec<CardRecord>('SELECT * FROM attempt_cards WHERE generation = ?', generation).toArray()[0];
		return {
			generation: record.generation,
			transitionId: record.transition_id,
			transitionedAt: record.transitioned_at,
			fromStatusId: record.from_status_id,
			changelogId: record.changelog_id,
			issueId: record.issue_id,
			issueKey: record.issue_key,
			roundAt: record.round_at,
			startedAt: record.started_at,
			deadline: record.deadline,
			nextCheckAt: record.next_check_at,
			scope: record.scope,
			phase: record.phase as CardPhase,
			stage: (record.stage ?? 'recheck') as WaitStage,
			cursor: record.cursor ?? 0,
			reason: result?.reason ?? null,
			note: result?.note ?? null,
			failures: record.failures,
			cardMessageId: card?.message_id ?? null,
			cardStatus: (card?.status ?? 'none') as AttemptRow['cardStatus'],
			cardAttempts: card?.attempts ?? 0,
			cardHash: card?.hash ?? null,
			cardRetryAt: card?.retry_at ?? null,
			cardEditFailures: card?.edit_failures ?? 0,
			mergesStartedAt: result?.merges_started_at ?? null,
			finishedAt: result?.finished_at ?? null,
			createdBy: record.created_by as AttemptRow['createdBy'],
		};
	}

	/**
	 * Попытки, готовые к обработке: время следующей проверки либо (до начала слияний) срок попытки —
	 * то же условие, по которому планируется alarm, поэтому задержка за пределами срока не мешает истечению.
	 */
	activeGenerations(now: number): number[] {
		return this.sql
			.exec<{ generation: number }>(
				"SELECT generation FROM attempts WHERE phase IN ('verifying', 'discovering', 'waiting', 'merging') AND next_check_at IS NOT NULL AND (CASE WHEN phase = 'merging' THEN next_check_at ELSE MIN(next_check_at, deadline) END) <= ? ORDER BY generation DESC",
				now,
			)
			.toArray()
			.map((row) => row.generation);
	}

	/** Все активные попытки независимо от расписания: для немедленной остановки при выключении. */
	allActiveGenerations(): number[] {
		return this.sql.exec<{ generation: number }>("SELECT generation FROM attempts WHERE phase IN ('verifying', 'discovering', 'waiting', 'merging') ORDER BY generation DESC").toArray().map((row) => row.generation);
	}

	insertAttempt(attempt: NewAttempt): void {
		this.sql.exec(
			"INSERT INTO attempts(issue_id, issue_key, generation, retried_from, transition_id, transitioned_at, from_status_id, changelog_id, started_at, deadline, next_check_at, scope, phase, created_by, stage, cursor) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'verifying', ?, 'recheck', 0)",
			attempt.issueId,
			attempt.issueKey,
			attempt.generation,
			attempt.retriedFrom,
			attempt.transitionedAt,
			attempt.fromStatusId,
			attempt.changelogId,
			attempt.startedAt,
			attempt.deadline,
			attempt.startedAt,
			attempt.scope,
			attempt.createdBy,
		);
		this.sql.exec('INSERT INTO attempt_results(generation) VALUES (?)', attempt.generation);
		this.sql.exec("INSERT INTO attempt_cards(generation, message_id, status, attempts) VALUES (?, NULL, 'none', 0)", attempt.generation);
	}

	/** Попытка, созданная нажатием Retry с карточки данной; null — эту попытку ещё не перезапускали. */
	retriedFrom(generation: number): number | null {
		return this.sql.exec<{ generation: number }>('SELECT generation FROM attempts WHERE retried_from = ? ORDER BY generation DESC LIMIT 1', generation).toArray()[0]?.generation ?? null;
	}

	/** Попытка, к которой относится событие; 0, пока попытка не создана. */
	eventGeneration(key: string): number {
		return this.sql.exec<{ generation: number }>('SELECT generation FROM events WHERE event_key = ?', key).toArray()[0]?.generation ?? 0;
	}

	/** Подтверждённый переход: попытка переходит к поиску PR; false — попытка уже отменена. */
	confirmTransition(generation: number, transitionId: string, transitionedAt: number, now: number): boolean {
		const confirmed = this.sql.exec("UPDATE attempts SET transition_id = ?, transitioned_at = ?, phase = 'discovering', next_check_at = ?, failures = 0, cursor = 0 WHERE generation = ? AND phase = 'verifying'", transitionId, transitionedAt, now, generation).rowsWritten > 0;
		if (confirmed) this.sql.exec('UPDATE events SET changelog_id = ?, transitioned_at = ? WHERE generation = ?', transitionId, transitionedAt, generation);
		if (confirmed) this.sql.exec('INSERT OR IGNORE INTO transitions(transition_id, generation, transitioned_at) VALUES (?, ?, ?)', transitionId, generation, transitionedAt);
		return confirmed;
	}

	transitionHandled(transitionId: string, generation: number): boolean {
		return this.sql.exec('SELECT transition_id FROM transitions WHERE transition_id = ? AND generation != ?', transitionId, generation).toArray().length > 0;
	}

	/** Снимок группы найден; false — попытка уже отменена, и снимок сохранять нельзя. */
	startWaiting(generation: number, now: number): boolean {
		return this.sql.exec("UPDATE attempts SET phase = 'waiting', next_check_at = ?, failures = 0, cursor = 0 WHERE generation = ? AND phase = 'discovering'", now, generation).rowsWritten > 0;
	}

	/**
	 * Начало слияния — одно синхронное действие с первым намерением: фаза merging, время начала
	 * и намерение по первому PR фиксируются без ожидания между записями, поэтому отменить попытку
	 * после этого нельзя, а до этого она остаётся ожидающей со сроком и полной сверкой.
	 */
	claimFirstMerge(generation: number, repo: string, number: number, now: number, resumeAt: number): boolean {
		const claimed = this.sql.exec("UPDATE attempts SET phase = 'merging', next_check_at = ?, stage = 'recheck', cursor = 0 WHERE generation = ? AND phase = 'waiting'", resumeAt, generation).rowsWritten > 0;
		if (!claimed) return false;
		const intent = this.sql.exec("UPDATE pulls SET status = 'merging', intent_at = ?, detail = NULL WHERE generation = ? AND repo = ? AND number = ? AND status IN ('ready', 'waiting')", now, generation, repo, number).rowsWritten > 0;
		if (intent) this.sql.exec('UPDATE attempt_results SET merges_started_at = ? WHERE generation = ?', now, generation);
		return intent;
	}

	cancelWaiting(generation: number, reason: string, now: number): boolean {
		const cancelled = this.sql.exec("UPDATE attempts SET phase = 'cancelled', next_check_at = NULL WHERE generation = ? AND phase IN ('verifying', 'discovering', 'waiting')", generation).rowsWritten > 0;
		if (cancelled) this.sql.exec('UPDATE attempt_results SET reason = ?, finished_at = ? WHERE generation = ?', reason, now, generation);
		return cancelled;
	}

	/** Отменяет остальные ожидающие попытки той же задачи и возвращает их номера. */
	cancelOtherWaiting(generation: number, reason: string, now: number): number[] {
		const other = this.sql.exec<{ generation: number }>("SELECT generation FROM attempts WHERE phase IN ('discovering', 'waiting') AND generation != ?", generation).toArray().map((row) => row.generation);
		for (const superseded of other) {
			this.sql.exec("UPDATE attempts SET phase = 'cancelled', next_check_at = NULL WHERE generation = ?", superseded);
			this.sql.exec('UPDATE attempt_results SET reason = ?, finished_at = ? WHERE generation = ?', reason, now, superseded);
		}
		return other;
	}

	postpone(generation: number, failures: number, nextCheckAt: number): void {
		this.sql.exec('UPDATE attempts SET failures = ?, next_check_at = ? WHERE generation = ?', failures, nextCheckAt, generation);
	}

	touch(generation: number, resumeAt: number): void {
		this.sql.exec('UPDATE attempts SET next_check_at = ? WHERE generation = ?', resumeAt, generation);
	}

	historyCursor(generation: number): HistoryCursor | undefined {
		const json = this.sql.exec<{ cursor: string | null }>('SELECT history_cursor AS cursor FROM attempts WHERE generation = ?', generation).toArray()[0]?.cursor;
		return json ? JSON.parse(json) : undefined;
	}

	saveHistory(generation: number, cursor: HistoryCursor): void {
		this.sql.exec('UPDATE attempts SET history_cursor = ? WHERE generation = ?', JSON.stringify(cursor), generation);
	}

	setRound(generation: number, at: number | null): void {
		this.sql.exec('UPDATE attempts SET round_at = ? WHERE generation = ?', at, generation);
	}

	setStage(generation: number, stage: WaitStage, cursor: number): void {
		this.sql.exec('UPDATE attempts SET stage = ?, cursor = ? WHERE generation = ?', stage, cursor, generation);
	}

	/** Завершает активную попытку; false — она уже завершена или отменена, итог не перезаписывается. */
	finish(generation: number, phase: CardPhase, reason: string | null, note: string | null, now: number): boolean {
		const finished = this.sql.exec("UPDATE attempts SET phase = ?, next_check_at = NULL WHERE generation = ? AND phase IN ('verifying', 'discovering', 'waiting', 'merging')", phase, generation).rowsWritten > 0;
		if (finished) this.sql.exec('UPDATE attempt_results SET reason = ?, note = ?, finished_at = ? WHERE generation = ?', reason, note, now, generation);
		return finished;
	}

	pulls(generation: number): PullRow[] {
		return this.sql.exec<PullRow>('SELECT generation, repo, number, head_ref AS headRef, head_sha AS headSha, title, status, detail, intent_at AS intentAt, result_at AS resultAt, result_code AS resultCode FROM pulls WHERE generation = ? ORDER BY repo, number', generation).toArray();
	}

	insertPulls(generation: number, pulls: NewPull[]): void {
		for (const pull of pulls) {
			this.sql.exec("INSERT INTO pulls(generation, repo, number, head_ref, head_sha, title, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')", generation, pull.repo, pull.number, pull.headRef, pull.headSha, pull.title);
		}
	}

	/** Для заблокированного PR сохраняется и код причины: решение по группе принимается после всех чтений. */
	setPullStatus(generation: number, repo: string, number: number, status: CardPullStatus, detail: string | null, reason: string | null = null): void {
		this.sql.exec('UPDATE pulls SET status = ?, detail = ?, result_code = ? WHERE generation = ? AND repo = ? AND number = ?', status, detail, reason, generation, repo, number);
	}

	recordMergeIntent(generation: number, repo: string, number: number, now: number): void {
		this.sql.exec("UPDATE pulls SET status = 'merging', intent_at = ?, detail = NULL WHERE generation = ? AND repo = ? AND number = ?", now, generation, repo, number);
	}

	recordMergeResult(generation: number, repo: string, number: number, status: 'merged' | 'failed' | 'unconfirmed', code: string, now: number): void {
		this.sql.exec('UPDATE pulls SET status = ?, result_at = ?, result_code = ? WHERE generation = ? AND repo = ? AND number = ?', status, now, code, generation, repo, number);
	}

	skipRemaining(generation: number, detail: string): void {
		this.sql.exec("UPDATE pulls SET status = 'skipped', detail = ? WHERE generation = ? AND status IN ('pending', 'ready', 'waiting', 'blocked')", detail, generation);
	}

	/**
	 * Остановка с отправленным, но неразрешённым запросом: GitHub мог выполнить слияние, поэтому PR
	 * помечается «результат не подтверждён» (а не «слияние…»), и карточка предупреждает проверить GitHub.
	 */
	markUnconfirmedMerges(generation: number, now: number): void {
		this.sql.exec("UPDATE pulls SET status = 'unconfirmed', result_at = ?, result_code = 'merge_unconfirmed' WHERE generation = ? AND status = 'merging'", now, generation);
	}

	hasMergedPull(generation: number): boolean {
		return this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM pulls WHERE generation = ? AND status = 'merged'", generation).one().count > 0;
	}

	// Поиск группы: уже прочитанные версии сохраняются, даже когда обход репозиториев прерван.
	insertObservedPull(generation: number, pull: NewPull): void {
		this.sql.exec('INSERT OR IGNORE INTO observed_pulls(generation, repo, number, head_ref, head_sha, title) VALUES (?, ?, ?, ?, ?, ?)', generation, pull.repo, pull.number, pull.headRef, pull.headSha, pull.title);
	}

	observedPulls(generation: number): NewPull[] {
		return this.sql
			.exec<NewPull>('SELECT repo, number, head_ref AS headRef, head_sha AS headSha, title FROM observed_pulls WHERE generation = ? ORDER BY repo, number', generation)
			.toArray();
	}

	clearDiscovery(generation: number): void {
		this.sql.exec('DELETE FROM observed_pulls WHERE generation = ?', generation);
	}

	hasRepositorySettings(generation: number, repo: string): boolean {
		return this.sql.exec('SELECT repo FROM repositories WHERE generation = ? AND repo = ?', generation, repo).toArray().length > 0;
	}

	saveSquashAllowed(generation: number, repo: string, allowed: boolean): void {
		this.sql.exec('INSERT OR REPLACE INTO repositories(generation, repo, squash_allowed) VALUES (?, ?, ?)', generation, repo, allowed ? 1 : 0);
	}

	squashAllowed(generation: number, repo: string): boolean {
		return this.sql.exec<{ allowed: number }>('SELECT squash_allowed AS allowed FROM repositories WHERE generation = ? AND repo = ?', generation, repo).toArray()[0]?.allowed === 1;
	}

	setCardSent(generation: number, messageId: number, hash: string): void {
		this.sql.exec(
			"UPDATE attempt_cards SET status = 'sent', message_id = ?, hash = ?, retry_at = NULL, edit_failures = 0 WHERE generation = ?",
			messageId,
			hash,
			generation,
		);
	}

	setCardHash(generation: number, hash: string): void {
		this.sql.exec('UPDATE attempt_cards SET hash = ?, retry_at = NULL, edit_failures = 0 WHERE generation = ?', hash, generation);
	}

	setCardFailed(generation: number): void {
		this.sql.exec("UPDATE attempt_cards SET status = 'failed', retry_at = NULL WHERE generation = ?", generation);
	}

	/** Повторяемый сбой доставки: повтор запланирован на `retryAt`, число подряд неудач сохраняется для ограничения. */
	setCardRetry(generation: number, retryAt: number, failures: number): void {
		this.sql.exec('UPDATE attempt_cards SET retry_at = ?, edit_failures = ? WHERE generation = ?', retryAt, failures, generation);
	}

	countCardAttempt(generation: number): void {
		this.sql.exec('UPDATE attempt_cards SET attempts = attempts + 1 WHERE generation = ?', generation);
	}

	/** Попытки, для которых наступило время повтора доставки карточки — независимо от фазы самой попытки. */
	dueCards(now: number): number[] {
		return this.sql
			.exec<{ generation: number }>('SELECT generation FROM attempt_cards WHERE retry_at IS NOT NULL AND retry_at <= ? ORDER BY generation DESC', now)
			.toArray()
			.map((row) => row.generation);
	}

	prune(generation: number, now: number, keepAttempts: number, eventRetentionMs: number): void {
		const cutoff = generation - keepAttempts;
		// Активная попытка и её журнал намерений не удаляются: по ним ещё идёт сверка результатов слияний.
		const stale = this.sql
			.exec<{ generation: number }>("SELECT generation FROM attempts WHERE generation <= ? AND phase NOT IN ('verifying', 'discovering', 'waiting', 'merging')", cutoff)
			.toArray()
			.map((row) => row.generation);
		for (const staleGeneration of stale) {
			this.sql.exec('DELETE FROM pulls WHERE generation = ?', staleGeneration);
			this.sql.exec('DELETE FROM repositories WHERE generation = ?', staleGeneration);
			this.sql.exec('DELETE FROM observed_pulls WHERE generation = ?', staleGeneration);
			this.sql.exec('DELETE FROM attempt_results WHERE generation = ?', staleGeneration);
			this.sql.exec('DELETE FROM attempt_cards WHERE generation = ?', staleGeneration);
			this.sql.exec('DELETE FROM attempts WHERE generation = ?', staleGeneration);
		}
		this.sql.exec('DELETE FROM events WHERE received_at < ?', now - eventRetentionMs);
	}

	/** Ближайшее из времён проверки активных попыток и отложенной доставки карточек; для ожидающих — не позже их срока. */
	nextAlarmTime(): number | null {
		return this.sql
			.exec<{ at: number | null }>(
				"SELECT MIN(at) AS at FROM (SELECT CASE WHEN phase = 'merging' THEN next_check_at ELSE MIN(next_check_at, deadline) END AS at FROM attempts WHERE phase IN ('verifying', 'discovering', 'waiting', 'merging') AND next_check_at IS NOT NULL UNION ALL SELECT retry_at AS at FROM attempt_cards WHERE retry_at IS NOT NULL)",
			)
			.one().at;
	}
}
