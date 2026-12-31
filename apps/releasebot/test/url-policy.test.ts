import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubRequest, RequestBudgetExceeded } from '../src/github/http';
import { fetchIssueSnapshot } from '../src/jira/client';
import { requirePublicHttpUrl, UrlPolicyError } from '../src/urlPolicy';

const github = { GITHUB_API_BASE_URL: 'https://api.github.com' };
const jira = { JIRA_BASE_URL: 'https://jira.example.com', JIRA_API_TOKEN: 'test' };
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { Location: location } });

afterEach(() => vi.restoreAllMocks());

describe('public API destinations', () => {
	it.each([
		'198.18.0.0', '198.19.255.255', '192.0.2.0', '192.0.2.255', '198.51.100.9', '203.0.113.9',
		'[2001:db8::]', '[2001:db8:ffff:ffff:ffff:ffff:ffff:ffff]', '[::ffff:127.0.0.1]', '[::ffff:a00:1]', '[::ffff:192.0.2.1]',
	])('rejects %s', (host) => {
		expect(() => requirePublicHttpUrl(`https://${host}/`)).toThrow(UrlPolicyError);
	});

	it.each(['198.17.255.255', '198.20.0.0', '192.0.1.255', '192.0.3.0', '[2001:db7::1]', '[2001:db9::1]'])('allows %s', (host) => {
		expect(requirePublicHttpUrl(`https://${host}/`).hostname).toBe(host);
	});

	it('validates every Jira redirect, including a relative hop to a second redirect', async () => {
		const request = vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(redirect('/moved'))
			.mockResolvedValueOnce(redirect('//[::ffff:127.0.0.1]/internal'));
		const onRequest = vi.fn();
		await expect(fetchIssueSnapshot(jira, 'BH-1942', { onRequest })).rejects.toMatchObject({ message: 'jira_url_not_allowed', transient: false });
		expect(request).toHaveBeenCalledTimes(2);
		expect(request).toHaveBeenLastCalledWith('https://jira.example.com/moved', expect.objectContaining({
			redirect: 'manual', headers: expect.objectContaining({ Authorization: 'Bearer test' }),
		}));
		expect(onRequest).toHaveBeenCalledTimes(2);
	});

	it('rejects a prohibited GitHub destination before contacting it', async () => {
		const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(redirect('http://198.18.0.1'));
		await expect(githubRequest(github, 'test', '/old')).rejects.toMatchObject({ failure: { kind: 'permanent', code: 'github_url_not_allowed' } });
		expect(request).toHaveBeenCalledTimes(1);
	});

	it('retains the pinned PUT on a same-origin redirect', async () => {
		const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(redirect('/new', 307)).mockResolvedValueOnce(Response.json({}));
		const onRequest = vi.fn();
		await githubRequest(github, 'test', '/old', { method: 'PUT', body: { sha: 'pinned' } }, { onRequest });
		expect(request).toHaveBeenLastCalledWith('https://api.github.com/new', expect.objectContaining({
			redirect: 'manual', method: 'PUT', body: JSON.stringify({ sha: 'pinned' }), headers: expect.objectContaining({ Authorization: 'Bearer test' }),
		}));
		expect(onRequest).toHaveBeenCalledTimes(2);
	});

	it('strips authorization on cross-origin reads and refuses cross-origin writes', async () => {
		const target = 'https://example.com/new';
		const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(redirect(target)).mockResolvedValueOnce(Response.json({}));
		await githubRequest(github, 'test', '/old');
		expect(request.mock.calls[1]![1]!.headers).not.toHaveProperty('Authorization');
		request.mockResolvedValueOnce(redirect(target, 308));
		await expect(githubRequest(github, 'test', '/old', { method: 'PUT' })).rejects.toThrow('github_url_not_allowed');
		expect(request).toHaveBeenCalledTimes(3);
	});

	it('bounds redirect loops and propagates budget exhaustion before the next fetch', async () => {
		const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => redirect('/loop'));
		await expect(githubRequest(github, 'test', '/loop')).rejects.toThrow('github_url_not_allowed');
		expect(request).toHaveBeenCalledTimes(6);
		const onRequest = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new RequestBudgetExceeded(); });
		await expect(fetchIssueSnapshot(jira, 'BH-1942', { onRequest })).rejects.toBeInstanceOf(RequestBudgetExceeded);
		expect(request).toHaveBeenCalledTimes(7);
	});
});
