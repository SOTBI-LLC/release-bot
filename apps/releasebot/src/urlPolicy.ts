// Исходящие запросы собираются из адресов конфигурации Worker. Перед отправкой адрес проверяется:
// только http/https, без учётных данных в URL и только публичный host — localhost, loopback,
// приватные и резервные адреса отклоняются независимо от того, откуда взято значение.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export class UrlPolicyError extends Error {
	readonly code = 'url_not_allowed';

	constructor() {
		super('url_not_allowed');
	}
}

function isReservedIPv4(parts: number[]): boolean {
	const [a, b, c, d] = parts;
	if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && c === 0 && d !== 9 && d !== 10) ||
		(a === 192 && b === 0 && c === 2) ||
		(a === 192 && b === 88 && c === 99) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	);
}

function isReservedIPv6(address: string): boolean {
	// URL нормализует IPv4-mapped IPv6 в ::ffff:xxxx:xxxx. Разрешаем только глобальный
	// unicast 2000::/3, исключая в нём документацию, тестовые и переходные сети.
	const [first, second = '0', third = '0'] = address.split(':');
	if (!/^[23][0-9a-f]{3}$/.test(first)) return true;
	return (
		(first === '2001' && second === 'db8') ||
		(first === '2001' && second === '2' && (third === '' || third === '0')) ||
		(first === '3fff' && second.length < 4) ||
		first === '2002'
	);
}

function isReservedHost(host: string): boolean {
	if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
	const ipv4 = host.match(IPV4);
	if (ipv4) return isReservedIPv4(ipv4.slice(1).map(Number));
	if (host.includes(':')) return isReservedIPv6(host.replace(/^\[|\]$/g, ''));
	return false;
}

/** Разбирает адрес и отклоняет всё, кроме http/https на публичном host без учётных данных. */
export function requirePublicHttpUrl(value: string, base?: URL): URL {
	let url: URL;
	try {
		url = new URL(value, base);
	} catch {
		throw new UrlPolicyError();
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UrlPolicyError();
	if (url.username !== '' || url.password !== '') throw new UrlPolicyError();
	if (isReservedHost(url.hostname.toLowerCase().replace(/\.$/, ''))) throw new UrlPolicyError();
	return url;
}

/** Проверяем каждый переход до отправки и учитываем его в общем бюджете вызова. */
export async function fetchPublicHttp(
	base: string,
	path: string,
	init: { method?: 'GET' | 'PUT'; headers: Record<string, string>; body?: string; signal: AbortSignal },
	onRequest?: () => void,
): Promise<Response> {
	let url = requirePublicHttpUrl(requirePublicHttpUrl(base).href.replace(/\/+$/, '') + path);
	let headers = init.headers;
	for (let redirects = 0; ; redirects++) {
		onRequest?.();
		const response = await fetch(url.href, { ...init, headers, redirect: 'manual' });
		const location = response.headers.get('Location');
		if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
		await response.body?.cancel();
		if (redirects >= MAX_REDIRECTS) throw new UrlPolicyError();
		const next = requirePublicHttpUrl(location, url);
		// Не переносим токен на другой origin и не превращаем запрос слияния в чтение.
		if (init.method === 'PUT' && (next.origin !== url.origin || response.status === 303)) throw new UrlPolicyError();
		if (next.origin !== url.origin) {
			headers = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'authorization'));
		}
		url = next;
	}
}
