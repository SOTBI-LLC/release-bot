import { describe, expect, it } from 'vitest';
import { CARD_TEXT_LIMIT, callbackData, parseJiraMergeCallback, pullReference, pullUrl, reasonText, renderCard } from '../src/jira/card';
import type { CardPull, CardView } from '../src/jira/card';

const pulls: CardPull[] = [
	{ repo: 'SOTBI-LLC/sotbisrv', number: 12, headRef: 'feature/BH-1942', headSha: 'aaa', title: 'Feature', status: 'waiting', detail: 'CI выполняется: CI' },
	{ repo: 'SOTBI-LLC/timetable', number: 7, headRef: 'fix/BH-1942', headSha: 'bbb', title: 'Fix', status: 'ready', detail: null },
];

const view = (overrides: Partial<CardView> = {}): CardView => ({
	issueId: '10194',
	issueKey: 'BH-1942',
	jiraBaseUrl: 'https://jira.example.com',
	generation: 3,
	phase: 'waiting',
	reason: null,
	note: null,
	deadline: Date.parse('2026-12-30T10:00:00+03:00'),
	nextCheckAt: Date.parse('2026-12-30T09:32:00+03:00'),
	pulls,
	retryable: false,
	cancellable: true,
	...overrides,
});

describe('attempt card', () => {
	it('shows the issue, pull links, every pull status and the next check in Moscow time', () => {
		const card = renderCard(view());
		expect(card.text).toContain('🔧 BH-1942 · попытка №3');
		expect(card.text).toContain('https://jira.example.com/browse/BH-1942');
		expect(card.text).toContain('следующая проверка 09:32 МСК');
		expect(card.text).toContain('Срок ожидания до 10:00 МСК.');
		expect(card.text).toContain('sotbisrv#12 (feature/BH-1942) — ⏳ ожидает: CI выполняется: CI');
		expect(card.text).toContain('timetable#7 (fix/BH-1942) — готов к слиянию');
		expect(card.text).toContain('https://github.com/SOTBI-LLC/sotbisrv/pull/12');
		expect(card.text).toContain('https://github.com/SOTBI-LLC/timetable/pull/7');
		expect(card.buttons).toEqual([{ text: 'Cancel', data: 'jm:cancel:10194:3' }]);
	});

	it('offers Cancel before merges and Retry after a stop before merges', () => {
		expect(renderCard(view({ phase: 'verifying', pulls: [], retryable: false, cancellable: true })).buttons.map((button) => button.text)).toEqual(['Cancel']);
		expect(renderCard(view({ phase: 'merging', cancellable: false })).buttons).toEqual([]);
		expect(renderCard(view({ phase: 'blocked', reason: 'ci_failed', note: 'sotbisrv#12: CI: failure', retryable: true, cancellable: false })).buttons).toEqual([
			{ text: 'Retry', data: 'jm:retry:10194:3' },
		]);
	});

	it('explains the stop reason with the pull reference', () => {
		const text = renderCard(view({ phase: 'blocked', reason: 'ci_failed', note: 'sotbisrv#12: CI: failure', retryable: true, cancellable: false })).text;
		expect(text).toContain('⛔ Остановлено до слияний.');
		expect(text).toContain('Причина: CI не прошёл. sotbisrv#12: CI: failure');
		expect(reasonText('jira_left_status')).toBe('задача покинула Ready to PROD');
		expect(reasonText('unknown_reason')).toBe('unknown_reason');
	});

	it('reports only confirmed merges in the final result', () => {
		const partial = renderCard(
			view({
				phase: 'partial',
				reason: 'merge_unconfirmed',
				note: 'timetable#7: результат не подтверждён',
				retryable: false,
				cancellable: false,
				pulls: [{ ...pulls[0]!, status: 'merged' }, { ...pulls[1]!, status: 'unconfirmed' }],
			}),
		).text;
		expect(partial).toContain('⚠️ Слияние выполнено частично');
		expect(partial).toContain('Подтверждено слияний: 1 из 2.');
		expect(partial).toContain('Не подтверждено результатов: 1');
		const success = renderCard(view({ phase: 'succeeded', pulls: pulls.map((pull) => ({ ...pull, status: 'merged' as const })) })).text;
		expect(success).toContain('✅ Все PR слиты (squash)');
		expect(success).toContain('Выкладка — вручную через уведомления о сборке');
		const expired = renderCard(view({ phase: 'expired', pulls: [], retryable: true, cancellable: false })).text;
		expect(expired).toContain('Истёк час ожидания');
	});

	it('keeps the whole card within the Telegram limit by shortening branches and CI details', () => {
		const checkName = 'Build and publish the docker image for the service and run the integration tests';
		const detail = `CI выполняется: ${Array.from({ length: 40 }, (_, index) => `${checkName} #${index}`).join(', ')}`;
		const crowded = view({
			pulls: Array.from({ length: 10 }, (_, index) => ({
				...pulls[0]!,
				repo: `SOTBI-LLC/service-${index}`,
				number: index + 1,
				headRef: `feature/BH-1942-${'x'.repeat(200)}`,
				status: 'waiting' as const,
				detail,
			})),
		});
		const text = renderCard(crowded).text;
		// Без бюджета такая карточка занимала бы более 4600 символов, и Telegram отклонил бы редактирование.
		expect(detail.length * 10).toBeGreaterThan(CARD_TEXT_LIMIT);
		expect(text.length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
		expect(text).toContain('🔧 BH-1942 · попытка №3');
		expect(text).toContain('⏳ Ожидание готовности группы');
		expect(text).toContain('Срок ожидания до 10:00 МСК.');
		for (let index = 0; index < 10; index += 1) {
			expect(text).toContain(`https://github.com/SOTBI-LLC/service-${index}/pull/${index + 1}`);
			// Ветка сокращена до 60 символов, пояснение — до оставшегося места; номер, статус и начало пояснения сохранены.
			const line = text.split('\n').find((candidate) => candidate.startsWith(`• service-${index}#${index + 1} `))!;
			expect(line.startsWith(`• service-${index}#${index + 1} (feature/BH-1942-${'x'.repeat(43)}…) — ⏳ ожидает: CI выполняется: ${checkName} #0, ${checkName} #1, `)).toBe(true);
			expect(line.endsWith('…')).toBe(true);
		}
	});

	it('shortens the stop note and lists the remaining pulls when even links do not fit', () => {
		const blocked = renderCard(view({ phase: 'blocked', reason: 'ci_failed', note: 'y'.repeat(2000), pulls: [], retryable: true, cancellable: false }));
		expect(blocked.text).toContain(`Причина: CI не прошёл. ${'y'.repeat(299)}…`);
		expect(blocked.text.length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
		expect(blocked.buttons.map((button) => button.text)).toEqual(['Retry']);
		const many = renderCard(view({ pulls: Array.from({ length: 40 }, (_, index) => ({ ...pulls[1]!, number: index + 1 })) })).text;
		expect(many.length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
		expect(many).toMatch(/…ещё \d+ PR\n\nСрок ожидания до 10:00 МСК\./);
	});

	it('hashes text and buttons to skip identical edits', () => {
		expect(renderCard(view()).hash).toBe(renderCard(view()).hash);
		expect(renderCard(view({ nextCheckAt: 1 })).hash).not.toBe(renderCard(view()).hash);
		expect(renderCard(view({ retryable: true })).hash).not.toBe(renderCard(view({ retryable: false })).hash);
	});

	it('encodes and validates callback data strictly', () => {
		expect(callbackData('retry', '10194', 7)).toBe('jm:retry:10194:7');
		expect(parseJiraMergeCallback('jm:cancel:10194:7')).toEqual({ action: 'cancel', issueId: '10194', generation: 7 });
		for (const bad of ['jm:cancel:10194', 'jm:deploy:10194:7', 'jm:cancel:abc:7', 'jm:cancel:10194:7:extra', 'release:cancel:10194:7', '']) {
			expect(parseJiraMergeCallback(bad)).toBeNull();
		}
		expect(pullReference({ repo: 'SOTBI-LLC/sotbisrv', number: 12 })).toBe('sotbisrv#12');
		expect(pullUrl('SOTBI-LLC/sotbisrv', 12)).toBe('https://github.com/SOTBI-LLC/sotbisrv/pull/12');
	});
});
