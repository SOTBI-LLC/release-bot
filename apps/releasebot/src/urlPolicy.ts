// Исходящие запросы собираются из адресов конфигурации Worker. Перед отправкой адрес проверяется:
// только http/https, без учётных данных в URL и только публичный host — localhost, loopback,
// приватные и резервные адреса отклоняются независимо от того, откуда взято значение.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_MAPPED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;
const IPV6_UNIQUE_LOCAL = /^f[cd][0-9a-f]{2}:/;
const IPV6_LINK_LOCAL = /^fe[89ab][0-9a-f]:/;

export class UrlPolicyError extends Error {
	readonly code = 'url_not_allowed';

	constructor() {
		super('url_not_allowed');
	}
}

function isReservedIPv4(parts: number[]): boolean {
	const [a = -1, b = -1] = parts;
	if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

function isReservedIPv6(address: string): boolean {
	const value = address.toLowerCase();
	if (value === '::' || value === '::1') return true;
	const mapped = value.match(IPV6_MAPPED);
	if (mapped) return isReservedIPv4(mapped[1]!.split('.').map(Number));
	return IPV6_UNIQUE_LOCAL.test(value) || IPV6_LINK_LOCAL.test(value);
}

function isReservedHost(host: string): boolean {
	if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
	const ipv4 = host.match(IPV4);
	if (ipv4) return isReservedIPv4(ipv4.slice(1).map(Number));
	if (host.includes(':')) return isReservedIPv6(host.replace(/^\[|\]$/g, ''));
	return false;
}

/** Разбирает адрес и отклоняет всё, кроме http/https на публичном host без учётных данных. */
export function requirePublicHttpUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new UrlPolicyError();
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UrlPolicyError();
	if (url.username !== '' || url.password !== '') throw new UrlPolicyError();
	if (isReservedHost(url.hostname.toLowerCase().replace(/\.$/, ''))) throw new UrlPolicyError();
	return url;
}
