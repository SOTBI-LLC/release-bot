// Bindings and vars are generated from this bot's Wrangler configuration.
export interface Env extends Cloudflare.Env {
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_BOT_INFO: string;
	TELEGRAM_WEBHOOK_SECRET_TOKEN: string;
	GITHUB_TOKEN: string;
	RELEASEBOT_SHARED_SECRET: string;
	/** Выделенный секрет webhook Jira Automation; не общий с уведомлениями о сборке. */
	JIRA_WEBHOOK_SECRET: string;
	/** Токен чтения Jira (API token с email либо PAT); права только на чтение задач. */
	JIRA_API_TOKEN: string;
	/** Отдельный токен GitHub для автослияния; не используется для запуска workflow. */
	GITHUB_MERGE_TOKEN: string;
}
