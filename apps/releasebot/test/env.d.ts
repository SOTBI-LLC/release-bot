export {};

// Секреты приложения задаются в .dev.vars и в Miniflare-биндинах тестов; в сгенерированный
// Cloudflare.Env попадают только vars и bindings из wrangler.jsonc.
declare global {
	namespace Cloudflare {
		interface Env {
			TELEGRAM_BOT_TOKEN: string;
			TELEGRAM_BOT_INFO: string;
			TELEGRAM_WEBHOOK_SECRET_TOKEN: string;
			GITHUB_TOKEN: string;
			RELEASEBOT_SHARED_SECRET: string;
			JIRA_WEBHOOK_SECRET: string;
			JIRA_API_TOKEN: string;
			GITHUB_MERGE_TOKEN: string;
		}
	}
}
