# releasebot

Приложение `apps/releasebot` в [монорепозитории Telegram-ботов](../../README.md). Все команды ниже выполняются из `apps/releasebot`, кроме установки зависимостей из корня репозитория.

Telegram-бот для управления релизами: принимает уведомления о сборке образа из CI, публикует сообщение в чат с кнопкой **release**, а по нажатию запускает GitHub Actions workflow (`workflow_dispatch`) в окружениях **dev** и **prod**.

Дополнительно — [автослияние по переходу Jira](#автослияние-по-переходу-в-jira): когда задача проекта `BH` попадает в **Ready to PROD**, бот находит все связанные PR, ждёт готовности всей группы и сливает их через squash. Выкладку он не запускает.

Развёрнут как [Cloudflare Worker](https://developers.cloudflare.com/workers/) — без контейнеров и постоянного HTTP-сервера.

## TL;DR — ключевые решения

| Вопрос | Решение | Почему |
|---|---|---|
| Telegram SDK | **grammY** | официально поддерживает Cloudflare Workers (fetch-based), активно поддерживается |
| HTTP-роутинг | **Hono** | де-факто стандарт для Workers, ~13 KB, Web-стандартные API |
| Состояние релизов | **Durable Object (SQLite backend)** | строгая консистентность между созданием релиза и нажатием кнопки; доступен и на Free-плане |
| Получение апдейтов | **только webhook** | в Workers нет персистентного процесса для long polling |
| Валидация | **zod** | компактная, типобезопасная схема входящих данных |
| Конфигурация | `wrangler.jsonc` + `wrangler secret put` | vars в репозитории, секреты — через CLI |
| Автослияние по Jira | **Durable Object `JiraMergeCoordinator` на задачу** | одна задача = одна очередь попыток; повторная доставка и гонки Cancel/alarm решаются синхронными запросами к SQLite |
| Метод слияния | **только squash с фиксированным head SHA** | единственный разрешённый `merge_method`; ни при каких условиях не merge commit, rebase или auto-merge GitHub |

---

## Как это работает

```
CI (GitHub Actions)                    Cloudflare Worker                    Telegram / GitHub
──────────────────                     ─────────────────                    ─────────────────

POST /build-notifications  ──────►  валидация + shared secret
  (X-Releasebot-Secret)             сохранение контекста в DO
                                    sendMessage в TELEGRAM_CHAT_ID
                                    с кнопкой [release]
                                              │
                                              ▼
                                    POST /telegram/webhook  ◄────  callback_query
                                              │
                         пользователь жмёт release → dev / prod
                                              │
                                              ▼
                                    workflow_dispatch  ──────────►  GitHub Actions
                                    (restart.yaml)
```

1. CI отправляет JSON с метаданными сборки на `POST /build-notifications`.
2. Worker сохраняет контекст релиза в Durable Object и публикует сообщение в Telegram.
3. Разрешённый пользователь нажимает **release** → выбирает **dev** или **prod**.
4. Worker вызывает `workflow_dispatch` в целевом репозитории с `tag` и `environment`.
5. Клавиатура обновляется: выполненное окружение помечается галочкой.

Контекст релиза живёт **24 часа**, затем удаляется alarm-ом Durable Object.

---

## Стек

| Компонент | Библиотека / сервис |
|---|---|
| Runtime | Cloudflare Workers |
| HTTP | Hono 4 |
| Telegram Bot API | grammY 1 |
| Валидация | zod 4 |
| Хранилище | Durable Object `ReleaseStore` |
| Тесты | Vitest + `@cloudflare/vitest-pool-workers` |
| CI/CD | GitHub Actions → `cloudflare/wrangler-action` |

---

## Структура проекта

```
apps/releasebot/
├── src/
│   ├── index.ts                 # Hono app: HTTP-роуты + export Durable Object'ы
│   ├── env.ts                   # сгенерированные bindings + секреты
│   ├── domain/
│   │   ├── notification.ts      # zod-схема BuildNotification
│   │   └── callback.ts          # parseCallbackData (release:/deploy:/noop)
│   ├── storage/
│   │   ├── releaseStore.ts      # Durable Object класс ReleaseStore
│   │   ├── client.ts            # getReleaseStore / getJiraMergeCoordinator
│   │   └── index.ts
│   ├── telegram/
│   │   ├── bot.ts               # grammY Bot + обработка callback_query
│   │   ├── access.ts            # isAllowedUser (TELEGRAM_ALLOWED_USER_IDS)
│   │   ├── jiraMerge.ts         # доставка карточки попытки + Cancel/Retry
│   │   └── view.ts              # клавиатуры и рендер сообщения
│   ├── github/
│   │   ├── client.ts            # dispatchWorkflow
│   │   ├── http.ts              # githubRequest, классификация ошибок
│   │   └── pulls.ts             # чтение PR/CI/настроек, squash-слияние
│   └── jira/
│       ├── coordinator.ts       # Durable Object JiraMergeCoordinator: фазы попытки
│       ├── store.ts             # SQLite координатора (литеральные запросы с биндингами)
│       ├── config.ts            # список репозиториев, флаг включения
│       ├── event.ts             # контракт тела webhook
│       ├── transition.ts        # подтверждение перехода по истории Jira
│       ├── branchKey.ts         # ключ задачи в имени ветки, снимок группы
│       ├── readiness.ts         # оценка CI и готовности PR
│       ├── schedule.ts          # интервал, backoff, срок
│       ├── client.ts            # чтение задачи и истории Jira
│       └── card.ts              # рендер карточки, разбор callback-команд
├── test/
│   ├── handlers.test.ts, index.spec.ts
│   ├── jira-*.test.ts           # контракт, клиенты, координатор, кнопки (имитация GitHub/Jira/Telegram)
│   └── jira-world.ts, jira-harness.ts, jira-history.ts
├── wrangler.jsonc
├── .dev.vars                    # локальные секреты (в .gitignore)
├── package.json
└── vitest.config.mts
```

---

## HTTP API

### `GET /healthz`

Проверка живости. Ответ: `204 No Content`.

### `POST /build-notifications`

Принимает уведомление о сборке и публикует сообщение в Telegram.

**Заголовки**

| Заголовок | Обязателен | Описание |
|---|---|---|
| `Content-Type` | да | `application/json` |
| `X-Releasebot-Secret` | да | Shared secret (`RELEASEBOT_SHARED_SECRET`) |

**Тело запроса**

| Поле | Тип | Обязателен | Описание |
|---|---|---|---|
| `repository` | string | да | `owner/name` репозитория |
| `ref` | string | да | Git ref для `workflow_dispatch` |
| `branch` | string | нет | Ветка (для отображения; fallback — `ref`) |
| `sha` | string | нет | SHA коммита (ссылка в сообщении) |
| `tag` | string | да | Тег образа, передаётся в workflow |
| `actor` | string | да | Кто запустил сборку |
| `commit_message` | string | нет | Сообщение коммита |
| `run_url` | string | да | Ссылка на GitHub Actions run |

**Ответы**

| Код | Описание |
|---|---|
| `202` | `{"release_id": "<id>"}` — релиз создан, сообщение отправлено |
| `400` | Ошибка валидации |
| `401` | Неверный или отсутствующий shared secret |

**Пример**

```bash
curl --fail-with-body \
  --request POST https://releasebot.<account>.workers.dev/build-notifications \
  --header 'Content-Type: application/json' \
  --header "X-Releasebot-Secret: ${RELEASEBOT_SHARED_SECRET}" \
  --data '{
    "repository": "SOTBI-LLC/service",
    "ref": "main",
    "branch": "main",
    "sha": "abc123",
    "tag": "v1.2.3",
    "actor": "octocat",
    "commit_message": "test release",
    "run_url": "https://github.com/SOTBI-LLC/service/actions/runs/1"
  }'
```

### `POST /telegram/webhook`

Обработчик webhook Telegram. Защищён заголовком `X-Telegram-Bot-Api-Secret-Token` (если задан `TELEGRAM_WEBHOOK_SECRET_TOKEN`). Ответ: `204 No Content`.

### `POST /jira/webhook`

Принимает событие Jira Automation о переходе задачи в **Ready to PROD** и запускает попытку автослияния. Защищён **отдельным** секретом `X-Jira-Webhook-Secret` (`JIRA_WEBHOOK_SECRET`), который проверяется до чтения тела. Контракт тела, ответы и жизненный цикл — в разделе [Автослияние по переходу в Jira](#автослияние-по-переходу-в-jira).

---

## Конфигурация

### Переменные (`wrangler.jsonc` → `[vars]`)

| Переменная | Описание |
|---|---|
| `GITHUB_API_BASE_URL` | Базовый URL GitHub API (по умолчанию `https://api.github.com`) |
| `TELEGRAM_API_BASE_URL` | Базовый URL Telegram API |
| `RELEASEBOT_WORKFLOW_FILE` | Имя workflow-файла для dispatch (например `restart.yaml`) |
| `TELEGRAM_ALLOWED_USER_IDS` | Список Telegram user id через запятую — кому разрешено жать кнопки (включая Cancel/Retry автослияния) |
| `TELEGRAM_CHAT_ID` | ID чата, куда отправляются уведомления о сборке и карточки попыток |
| `JIRA_BASE_URL` | Адрес Jira Cloud (например `https://<account>.atlassian.net`) |
| `JIRA_USER_EMAIL` | Email пользователя для Basic-аутентификации API token'а; пусто — используется Bearer PAT |
| `JIRA_MERGE_REPOSITORIES` | Полные имена `owner/name` через запятую — где искать PR; пустой или ошибочный список останавливает интеграцию |
| `JIRA_MERGE_ENABLED` | Автослияние включено только значением `"true"`; любое другое значение выключает его |

### Секреты (`wrangler secret put`)

| Секрет | Описание |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Токен бота |
| `TELEGRAM_BOT_INFO` | JSON-ответ `getMe` одной строкой (чтобы не вызывать `getMe` на каждый запрос) |
| `TELEGRAM_WEBHOOK_SECRET_TOKEN` | Secret token для webhook |
| `GITHUB_TOKEN` | PAT или GitHub App token с правом `actions:write` — только для `workflow_dispatch` |
| `RELEASEBOT_SHARED_SECRET` | Shared secret для `X-Releasebot-Secret` |
| `JIRA_WEBHOOK_SECRET` | Выделенный секрет webhook Jira Automation; не общий с уведомлениями о сборке |
| `JIRA_API_TOKEN` | Токен чтения Jira: API token (с `JIRA_USER_EMAIL`) либо PAT; достаточно прав на чтение задач |
| `GITHUB_MERGE_TOKEN` | Отдельный токен GitHub для автослияния: чтение PR и `Pull requests: Write` в репозиториях списка; не используется для запуска workflow |

Получить `TELEGRAM_BOT_INFO`:

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMe"
# сохраните поле result как однострочный JSON
```

### Локальная разработка (`.dev.vars`)

```bash
# .dev.vars — НЕ коммитить
TELEGRAM_BOT_TOKEN=123456:AA...
TELEGRAM_BOT_INFO={"id":123456,"is_bot":true,"first_name":"ReleaseBot","username":"my_release_bot"}
TELEGRAM_WEBHOOK_SECRET_TOKEN=dev-secret
GITHUB_TOKEN=ghp_xxx
RELEASEBOT_SHARED_SECRET=dev-shared-secret
# автослияние по Jira (значения-заглушки — в .dev.vars.example)
JIRA_WEBHOOK_SECRET=dev-jira-secret
JIRA_API_TOKEN=dev-jira-token
GITHUB_MERGE_TOKEN=dev-merge-token
```

`wrangler dev` автоматически подхватывает `.dev.vars`.

---

## Подготовка Telegram

Перед деплоем нужно получить значения для `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` и `TELEGRAM_ALLOWED_USER_IDS`.

### 1. Создать бота

1. Создать бота через `@BotFather` и сохранить token в `TELEGRAM_BOT_TOKEN`.
2. Добавить бота в Telegram-чат или канал, куда будут приходить build-уведомления.
3. Получить `TELEGRAM_BOT_INFO` (см. выше) и сохранить как секрет.

### 2. Получить `TELEGRAM_CHAT_ID`

1. Добавить бота в нужную группу или канал.
2. Написать в чат любое сообщение, например `/start` или `test`.
3. Выполнить:

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates"
```

4. Найти `message.chat.id` в ответе:

```json
{
  "message": {
    "chat": {
      "id": -123456789,
      "title": "SOTBI releases",
      "type": "group"
    }
  }
}
```

5. Сохранить значение `id` целиком в `wrangler.jsonc` → `[vars]` или в `.dev.vars` для локальной разработки.

Для супергрупп и каналов `chat_id` обычно начинается с `-100`, например `-1001234567890`. Минус — часть id, его нужно сохранять.

Если `getUpdates` возвращает пустой `result`:

- бот добавлен в чат, но после добавления не было новых сообщений;
- у бота включён webhook — временно удалить его, затем повторить:

```bash
curl --request POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteWebhook"
```

После деплоя webhook регистрируется заново (см. [Регистрация webhook](#регистрация-webhook)).

### 3. Получить `TELEGRAM_ALLOWED_USER_IDS`

Numeric user id — id Telegram-аккаунта, не username и не `@login`. Список id через запятую: кто имеет право нажимать release-кнопки.

**Способ A — через `getUpdates`:** пользователь пишет боту в личку `/start`, затем:

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates"
```

Найти `message.from.id`:

```json
{
  "message": {
    "from": {
      "id": 123456789,
      "is_bot": false,
      "first_name": "Ivan",
      "username": "ivan"
    }
  }
}
```

**Способ B — через callback:** если бот уже отправил release-сообщение, id будет в `callback_query.from.id` (удобно, когда webhook уже работает).

**Способ C — через бота-помощника:** например `@userinfobot` — в whitelist добавлять число, не username.

### Различия

| Переменная | Что это | Пример |
|---|---|---|
| `TELEGRAM_CHAT_ID` | Куда бот отправляет release-сообщения (группа, канал, личка) | `-1001234567890` |
| `TELEGRAM_ALLOWED_USER_IDS` | Кто может нажимать release-кнопки (id пользователей) | `123456789,987654321` |

Whitelist проверяется на каждом callback: если пользователь видит сообщение, но его id не в списке, кнопки не сработают.

---

## Быстрый старт

### Требования

- Node.js 24+
- Yarn (через corepack)
- Аккаунт Cloudflare + `wrangler login`

### Установка и запуск

```bash
corepack enable
# Из корня монорепозитория:
yarn install
cd apps/releasebot
cp .dev.vars.example .dev.vars
# Заполнить .dev.vars
yarn dev          # wrangler dev, порт 8787 по умолчанию
```

### Тесты

```bash
yarn test         # vitest
yarn test:run     # однократный прогон
```

### Деплой

```bash
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_BOT_INFO
wrangler secret put TELEGRAM_WEBHOOK_SECRET_TOKEN
wrangler secret put GITHUB_TOKEN
wrangler secret put RELEASEBOT_SHARED_SECRET

yarn deploy       # wrangler deploy
```

При push в `main` деплой выполняется автоматически через корневой `.github/workflows/deploy.yaml` из каталога `apps/releasebot` (нужны секреты `CLOUDFLARE_API_TOKEN` и `CLOUDFLARE_ACCOUNT_ID`).

### Регистрация webhook

После деплоя:

```bash
curl --request POST \
  "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  --form "url=https://releasebot.<account>.workers.dev/telegram/webhook" \
  --form "secret_token=${TELEGRAM_WEBHOOK_SECRET_TOKEN}"
```

Проверка:

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
```

### Локальная отладка webhook

Telegram не достучится до `localhost` — нужен публичный туннель:

```bash
yarn dev
cloudflared tunnel --url http://localhost:8787   # или ngrok http 8787

curl --request POST \
  "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  --form "url=https://<TUNNEL_URL>/telegram/webhook" \
  --form "secret_token=dev-secret"
```

---

## Автослияние по переходу в Jira

Выключено по умолчанию: `JIRA_MERGE_ENABLED = "false"`. После включения Jira Automation отправляет `POST /jira/webhook`, когда задача проекта `BH` переходит в **Ready to PROD** (ID статуса `10500`). Бот подтверждает переход по истории Jira, находит все открытые PR в `master` с ключом задачи в имени исходной ветки, фиксирует группу и head SHA, ждёт готовности **всей** группы и сливает каждый PR только squash. Команда видит ход попытки в одной карточке Telegram и управляет ею кнопками **Cancel** и **Retry**.

### Граница: слияние, сборка, выкладка

- Бот выполняет ровно один вид записи в GitHub: `PUT /repos/{owner}/{repo}/pulls/{number}/merge` с `merge_method: "squash"` и `sha`. `workflow_dispatch` автослиянием не вызывается никогда.
- Слияние не даёт разрешения на выкладку. Релиз по-прежнему запускается вручную через уведомления о сборке (кнопка **release** → **dev**/**prod**).
- Собственные workflow репозиториев реагируют на слияние сами: timetable собирает образ по `pull_request: closed`, остальные — по `push` в `master`, reporter — по `push` в `develop`. Это не действия бота.
- Межрепозиторного слияния нет: группа — несколько независимых PR, GitHub не даёт атомарности. Если первый PR слит, а второй отклонён, попытка завершается как **частичная**: слитое остаётся слитым, остальные PR не тронуты, дальнейшее — вручную.

### Контракт Jira

Правило Jira Automation: триггер **Field value changed** (Status), условие перехода в `Ready to PROD`, действие **Send web request** (`POST`, `JSON`) на `https://releasebot.<account>.workers.dev/jira/webhook` с заголовком `X-Jira-Webhook-Secret` и телом из smart values:

```json
{
  "issueId": "{{issue.id}}",
  "issueKey": "{{issue.key}}",
  "projectKey": "{{issue.project.key}}",
  "fromStatusId": "{{changelog.status.from}}",
  "toStatusId": "{{changelog.status.to}}",
  "transitionedAt": "{{issue.updated.jiraDateTime}}"
}
```

Неизвестные поля отклоняются (`400`). `changelogId` (ID записи истории) Jira Automation не отдаёт, поэтому бот находит его сам по истории задачи. Перед включением отправьте тестовое событие из правила и сверьте фактический JSON с этим контрактом.

**Как бот отличает переходы** — на обезличенной истории реальной задачи (ID записей, время и ID статусов сохранены, люди и тексты убраны; `10500` — Ready to PROD, `10100` — deployed to dev, `3` — In Progress, `10000` — To Do, `6` — Closed, `10102` — Now on prod):

| ID записи | Время (МСК) | Смена статуса | Значение для бота |
|---|---|---|---|
| 58858 | 02.12.2026 20:11:53 | To Do (10000) → In Progress (3) | не целевой |
| 58861 | 03.12.2026 01:35:16 | In Progress → In Progress (запись Automation for Jira вместе со сменой исполнителя) | игнорируется: статус не изменился |
| 58886 | 04.12.2026 18:30:10 | комментарий без смены статуса | игнорируется |
| 58940 | 08.12.2026 01:48:23 | In Progress → deployed to dev | не целевой |
| **58957** | 08.12.2026 16:27:18 | deployed to dev → **Ready to PROD** | **первый переход** — попытка №1 |
| 58992 | 09.12.2026 19:09:12 | Ready to PROD → deployed to dev | выход из статуса: попытка №1 больше не действует |
| 58993 | 09.12.2026 19:09:53 | deployed to dev → Closed (в одной записи с resolution) | — |
| 59003–59005 | 11.12.2026 15:22–15:23 | Closed → deployed to dev → Now on prod → deployed to dev | — |
| **59052** | 14.12.2026 15:10:12 | deployed to dev → **Ready to PROD** | **новый переход** — попытка №2 |
| 59054 | 14.12.2026 15:10:24 | Ready to PROD → Closed (в одной записи со сменой исполнителя) | выход из статуса |

Переход считается актуальным, когда задача та же, проект `BH`, задача всё ещё в `10500` и **последняя смена её статуса** — это переход из другого статуса в `10500`, совпадающий с событием (по ID записи, иначе по исходному статусу и времени в пределах 10 секунд). Поэтому:

- повторная доставка того же события не создаёт попытку и сообщение, а переход, уже обработанный другой попыткой, отменяется как повтор;
- выход из статуса и повторный вход различаются: старое согласование не позволяет слить, новый переход допускает новую попытку;
- изменение описания, комментария или исполнителя без смены статуса попытку не создаёт и не останавливает.

### Настройка

1. **Секреты** — `wrangler secret put JIRA_WEBHOOK_SECRET JIRA_API_TOKEN GITHUB_MERGE_TOKEN` (по одному): случайный секрет только для этого маршрута; токен чтения Jira (API token с `JIRA_USER_EMAIL` либо PAT); отдельный токен GitHub с чтением PR и `Pull requests: Write` в репозиториях списка. Токен выкладки `GITHUB_TOKEN` автослиянием не используется.
2. **Переменные** — `JIRA_BASE_URL`, `JIRA_USER_EMAIL`, `JIRA_MERGE_REPOSITORIES` (начальный список: `SOTBI-LLC/sotbisrv`, `timetable`, `motivation`, `parser1c`, `reporter`, `excelgen`, `notifier` той же организации). Изменение списка не требует правки кода: сохранённая в попытке область поиска сверки с текущей, и попытка останавливается с причиной «изменился список репозиториев». Пустой или ошибочный список (не `owner/name`, пустой элемент, повтор) — отказ, а не пустая группа.
3. **Правило Jira** — см. контракт выше. Правило срабатывает только на переход, поэтому задачи, уже находящиеся в статусе при включении, не запускают попыток.
4. **Включение** — `JIRA_MERGE_ENABLED = "true"` и деплой. До этого маршрут отвечает `{"accepted":false,"reason":"disabled"}`.
5. **Отключение** — `JIRA_MERGE_ENABLED = "false"` и деплой, затем выключить правило Jira. Активные ожидания останавливаются при ближайшем alarm (не дольше двух минут) с причиной «автослияние выключено», новые события и Retry отклоняются, начатые слияния не продолжаются. Откат Worker сам по себе не отменяет уже выполненные слияния.
6. **Защита не обходится.** Бот не запрашивает административных прав и не обходит правила веток: если GitHub запрещает слияние (`mergeable_state = blocked`), попытка ждёт до срока. На плане GitHub Free правила веток недоступны (API отвечает `403`), поэтому дополнительных требований нет — см. таблицу ниже.

### Жизненный цикл попытки

Одна задача — один Durable Object `JiraMergeCoordinator`, в нём — последовательные поколения попыток (хранятся последние 10). Кнопки относятся к последней попытке и к сообщению своей карточки; кнопка старой попытки отклоняется.

| Фаза | Что происходит |
|---|---|
| `verifying` | чтение задачи и истории Jira, подтверждение перехода |
| `discovering` | полный постраничный обход всех репозиториев, снимок группы (репозиторий, номер PR, head SHA) |
| `waiting` | раунд проверки каждые 2 минуты: переход в Jira всё ещё актуален, группа и SHA не изменились, готовность каждого PR |
| `merging` | последовательные squash-запросы; перед каждым — свежая сверка PR |
| `succeeded` / `partial` / `failed` | слияния начались: подтверждены все / часть / ни один |
| `blocked` | остановлена до слияний по препятствию (см. причины) |
| `cancelled` | отменена кнопкой Cancel, заменена новой попыткой или выключена настройкой |
| `expired` | истёк час с начала попытки, слияния не начаты |

Срок попытки — один час с начала; повторы при сбоях его не продлевают. Retry создаёт новую попытку с новым сроком.

**Ответы webhook**

| Код | Тело | Смысл |
|---|---|---|
| `202` | `{"accepted":true,"reason":"accepted","generation":N}` | создана попытка №N, событие сохранено до ответа |
| `202` | `{"accepted":false,"reason":"duplicate","generation":N}` | повторная доставка того же события: ни попытки, ни сообщения |
| `202` | `{"accepted":false,"reason":"other_project"}` / `"other_status"` / `"same_status"` | событие не запускает попытку |
| `202` | `{"accepted":false,"reason":"disabled"}` | интеграция выключена |
| `503` | `{"accepted":false,"reason":"configuration"}` | список репозиториев пуст или неверен |
| `503` | `{"accepted":false,"reason":"storage_unavailable"}` | хранилище недоступно; Jira повторит доставку |
| `401` | `unauthorized` | неверный или отсутствующий `X-Jira-Webhook-Secret`; тело не читается |
| `400` | описание ошибки схемы | тело не соответствует контракту |

### Поиск группы PR

Ищутся только открытые PR с базой `master` во всех репозиториях списка. В имени **исходной ветки** должен быть ровно один полный ключ Jira, совпадающий с ключом задачи; заголовок и описание PR не участвуют. Ключ ограничен началом/концом имени либо символом, отличным от латинской буквы и цифры (`_` и `-` — разделители).

Для задачи `BH-1942` (тот же набор использован в тестах `test/jira-branch.test.ts`):

| Имя ветки | Результат |
|---|---|
| `BH-1942`, `fix/BH-1942`, `feature/BH-1942`, `feature/BH-1942-description`, `fix/BH-1942_fix`, `release/BH-1942` | входит в группу |
| `BH-19420`, `XBH-1942`, `bh-1942`, `BH-194` | не входит: другой номер, чужой ключ, другой регистр |
| `feature/BH-1942-BH-1918` | не входит: два ключа |
| ключ только в заголовке PR | не входит |
| закрытый PR, PR в `main` или `develop`, PR из форка | не входит / блокирует группу |

Несколько PR из одного репозитория допустимы; порядок слияния — по репозиторию и номеру. Группа ограничена десятью PR (бюджет subrequest одного раунда), иначе попытка останавливается.

**Правила изменения группы.** Во время ожидания и непосредственно перед слиянием бот повторяет обход и сверяет группу со снимком. Любое изменение останавливает попытку без слияний и без автоматического принятия нового состава: найден новый подходящий PR, PR закрыт или переведён на другую базу, в PR появился новый коммит (изменился head SHA), изменился список репозиториев. Новый состав или новый SHA участвуют только в новой попытке. Неполученная страница хотя бы одного репозитория — «не удалось получить полный список PR», а не «PR не найдены».

### Источники CI и правила GitHub

Проверяются **Check Runs** и статусы коммита для head SHA каждого PR; успех подтверждается только завершённым успешным результатом. При повторных запусках учитывается последний запуск с тем же именем; `stale` игнорируется. Провалённые, отменённые (`cancelled`, `timed_out`, `action_required`, `startup_failure`) и выполняющиеся проверки не дают готовности. Отсутствие любых данных — «нет результатов CI», а не успех.

| Репозиторий | Проверки до слияния (`pull_request` → `master`) | Правила веток, слияние | Особенности |
|---|---|---|---|
| `sotbisrv` | **Lint, Test, Build & push image** (`deploy.yaml`) | Free: правил нет; squash разрешён, auto-merge выключен | результаты — Check Runs; commit statuses пустые |
| `timetable` | **Deploy Dynamic** (`deploy-dynamic.yaml`): Lint, Test, Build, Restart Dynamic | то же | Restart Dynamic выполняется с `if: always()` и переводит задачу Jira в **HOT to develop** при каждом обновлении PR — после нового коммита задача покидает Ready to PROD, и попытка останавливается; **Lint, Test, Build & push image** запускается только по `pull_request: closed`; Playwright E2E — только вручную |
| `motivation` | **Lint, Test, Build & push image** | то же | Move jira issue / Code Quality — вызываемые или ручные, в проверках PR не участвуют |
| `parser1c` | **Lint, Test, Build & push image** (также `main`) | то же | — |
| `reporter` | **Lint, Test, Build & push image** (`master`, `main`, `develop`) | то же | тот же workflow собирает по `push` только в `develop`: слияние в `master` не запускает сборку; commit status CodeRabbit учитывается наравне с Check Runs |
| `excelgen` | **Lint, Test, Build & push image** (также `main`) | то же | — |
| `notifier` | **Lint, Test, Build & push image** (также `main`) | то же | commit status CodeRabbit учитывается наравне с Check Runs |

Ручные запуски `restart` могут появляться как Check Runs на head SHA; они учитываются по тем же правилам (последний по имени). Если в репозитории появятся правила веток (переход на платный план), бот не станет их обходить: `mergeable_state = blocked` означает ожидание одобрения или обязательных проверок до срока попытки. Отставание ветки от `master` само по себе не препятствует — если GitHub разрешает слияние.

### Расписание и причины остановки

Проверка незавершённого CI и отсутствующего одобрения — каждые 2 минуты. При временной недоступности GitHub или Jira (сеть, `429`, `5xx`) задержка растёт экспоненциально: 2, 4, 8, 16, затем максимум 30 минут; больший `Retry-After` источника учитывается. Всё ожидание ограничено одним часом с начала попытки, повторы его не продлевают. После начала слияний срок ожидания не действует, завершение ограничено двумя часами.

| Причина в карточке | Код | Когда |
|---|---|---|
| открытых PR с ключом задачи не найдено | `no_pulls` | полный поиск не нашёл ни одного подходящего PR |
| не удалось получить полный список PR | `search_incomplete` | репозиторий недоступен или страница не получена |
| слишком много PR для одной попытки | `too_many_pulls` | больше 10 PR |
| в группе есть черновик | `draft` | один из PR — draft |
| есть PR из форка | `fork` | исходная ветка в другом репозитории |
| PR переведён на другую базовую ветку | `base_changed` | база больше не `master` |
| PR закрыт | `closed` | PR закрыт или уже слит |
| есть конфликт с master | `conflict` | `mergeable: false` или `dirty` |
| CI не прошёл | `ci_failed` | проваленная или отменённая проверка head SHA |
| squash запрещён настройками репозитория | `squash_disabled` | `allow_squash_merge: false` или архив |
| состав группы или версии кода изменились | `group_changed` | новый PR, закрытие, смена базы, новый коммит |
| задача покинула Ready to PROD | `jira_left_status` | при повторной сверке задача в другом статусе |
| Jira недоступна, переход не подтверждён | `jira_unavailable` | постоянная ошибка чтения Jira (`401`, `403`, схема) |
| переход не подтверждён историей Jira | `not_confirmed` | последняя смена статуса — не переход события (в том числе после выхода и возврата) |
| изменился список репозиториев | `scope_changed` | текущая конфигурация отличается от зафиксированной |
| ошибка чтения GitHub | `github_error` | постоянная ошибка при чтении PR или настроек |
| автослияние выключено | `disabled` | `JIRA_MERGE_ENABLED` перестал быть `"true"` |
| PR изменился перед запросом слияния | `precondition` | при свежей сверке перед запросом: новый коммит, закрытие, конфликт, правило |
| GitHub отклонил запрос слияния | `merge_rejected` | `405`/`409` на запрос слияния |
| результат запроса слияния не подтверждён | `merge_unconfirmed` | ответ потерян, а PR не слит: запрос не повторяется |
| отменено пользователем / заменена новой попыткой / этот переход уже обработан другой попыткой | `user` / `superseded` / `duplicate_transition` | управление из Telegram и повторные доставки |

### Слияние и подтверждение результата

1. Перед каждым запросом бот заново читает настройки репозитория и сам PR: тот же head SHA, открыт, не черновик, база `master`, не форк, squash разрешён, без конфликта. Если GitHub ещё вычисляет слияние или правила временно блокируют — проверка повторяется позже.
2. Запрос отправляется с **зафиксированным SHA**: если head изменился после проверки, GitHub отклоняет его (`409`), и бот не повторяет запрос с подменённым SHA.
3. **Намерение** запроса записывается в хранилище до отправки (output gate фиксирует запись раньше исходящего запроса), **результат** — после ответа. Если обработчик оборвался или ответ потерян (сетевая ошибка, `5xx` после отправки, повтор alarm), бот читает состояние PR: слитый PR с тем же head SHA подтверждается как слитое; открытый — помечается «результат не подтверждён», и запрос **не отправляется повторно вслепую**.
4. Успех группы объявляется только после подтверждения каждого слияния. Если какой-то PR отклонён или не подтверждён, остальные не сливаются (пропущены), карточка показывает «Подтверждено слияний: X из Y» и призыв проверить GitHub.

### Telegram: карточка, Cancel, Retry

На попытку создаётся одно сообщение в `TELEGRAM_CHAT_ID`, оно редактируется по мере изменения состояния: задача и ссылка на Jira, ссылки на PR и состояние каждого, время следующей проверки или срок, причина остановки, итог. Ошибка доставки карточки не влияет на попытку: при повторяемой ошибке отправка повторяется один раз, при безнадёжной карточка помечается недоставленной, а слияния продолжаются по расписанию.

Кнопки доступны только пользователям из `TELEGRAM_ALLOWED_USER_IDS` и только в чате релизов.

- **Cancel** — до начала слияний (`verifying`, `discovering`, `waiting`). Отмена сохраняется в том же сообщении; последующие проверки этой попытки слияние не начинают, даже если проверка готовности уже прошла — заявка на слияние синхронно проверяет фазу. После начала слияний кнопка недоступна.
- **Retry** — для попытки, остановленной до слияний (`blocked`, `cancelled`, `expired`), а также для `failed`, где ни один PR не подтверждён слитым. Создаёт **новую** попытку: заново проверяется Jira (задача должна всё ещё быть в Ready to PROD, а переход — последней сменой статуса), снимается актуальный снимок PR и SHA, создаётся отдельная карточка и новый часовой срок; сообщение старой попытки сохраняет её итог. Двойное нажатие даёт одну попытку.
- Retry недоступен после частичного слияния: слитые PR остаются слитыми, остальные — вручную. Кнопка устаревшей попытки или чужого сообщения отклоняется с пояснением.

### Хранилище и миграции

`JiraMergeCoordinator` — отдельный SQLite Durable Object (binding `JIRA_MERGE_COORDINATOR`), один экземпляр на задачу по её числовому ID. Таблицы создаются в конструкторе под `blockConcurrencyWhile`; все запросы — литеральный SQL с позиционными биндингами. Схема добавлена миграцией `v2`; `v1`, класс `ReleaseStore` и binding `RELEASE_STORE` не изменялись — это идентичность существующего деплоя и данных, их нельзя переименовывать при переносах. События хранятся 7 дней для распознавания повторной доставки, попытки — последние 10 на задачу.

### Ограничения

- Один раунд проверки укладывается в бюджет Free-плана (50 subrequest на вызов) только при группе до 10 PR: 2 чтения Jira, до 7 списков PR, 2–3 запроса на PR, карточка.
- Автоматически сливаются только PR репозиториев из `JIRA_MERGE_REPOSITORIES`; PR с несколькими ключами, из форков и в другие ветки требуют ручного слияния.
- Бот не обновляет ветку относительно `master` и не запрашивает ревью: если правила GitHub требуют этого, попытка истекает через час.

---

## Архитектурные ограничения Workers

Прочитать **до** доработок — несколько решений нельзя исправить «по пути» без переделки архитектуры.

### Stateless-природа воркера

Worker — обработчик одного запроса, а не долгоживущий сервер. Изолят может быть выгружен между запросами. Любое состояние между `release:` и `deploy:` обязано жить в Durable Object, а не в module-scope переменной.

Используется **один именованный инстанс** Durable Object (`idFromName("global")`) — все обращения сериализуются рантаймом.

### Long polling недоступен

Единственный реалистичный режим для прод-бота на Workers — **webhook**. Telegram сам доставляет апдейты на `POST /telegram/webhook`.

### Повторная доставка апдейтов

Telegram при таймауте или 5xx **повторяет** апдейт. Повторный `deploy:id:env` снова вызовет `workflow_dispatch`. При необходимости добавьте дедупликацию по `update_id` в Durable Object.

### KV не подходит для release-store

Workers KV реплицируется с задержкой до 60 секунд. Durable Object даёт строгую консистентность — поэтому выбран именно DO.

---

## Мониторинг и откат

| Задача | Команда |
|---|---|
| Live-логи | `wrangler tail` |
| Список деплоев | `wrangler deployments list` |
| Откат | `wrangler rollback [deployment-id]` |

Observability включена в `wrangler.jsonc`. Для долгого хранения логов настройте Logpush.

---

## Чек-лист готовности к production

- [ ] `wrangler deploy --dry-run` проходит без предупреждений о размере бандла
- [ ] `setWebhook` зарегистрирован с `secret_token`, `getWebhookInfo` не показывает `last_error_message`
- [ ] Все секреты заданы через `wrangler secret put`, ни один не попал в git
- [ ] `TELEGRAM_ALLOWED_USER_IDS` проверен (чужой аккаунт получает отказ)
- [ ] Durable Object alarm чистит протухшие релизы (проверить через `wrangler tail`)
- [ ] Повторная доставка Telegram update не приводит к нежелательному двойному deploy, либо это осознанно допустимо
- [ ] Настроен `wrangler tail` / Logpush для отладки инцидентов
- [ ] План отката (`wrangler rollback`) описан и протестирован
- [ ] Автослияние по Jira (если включено): секреты `JIRA_WEBHOOK_SECRET`, `JIRA_API_TOKEN`, `GITHUB_MERGE_TOKEN` заданы; тестовое событие правила сверено с контрактом; `JIRA_MERGE_REPOSITORIES` перечисляет только нужные репозитории; `JIRA_MERGE_ENABLED = "true"` выставлен последним
- [ ] Порядок отключения автослияния известен дежурным (`JIRA_MERGE_ENABLED = "false"` + выключение правила Jira)

---

## Лицензия

Приватный репозиторий SOTBI-LLC.
