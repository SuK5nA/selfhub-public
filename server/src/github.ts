import { githubIssueSchema, type GithubIssue, type GithubRepository, type GithubSyncError } from '@selfhub/shared';

export class GithubPullError extends Error {
  constructor(readonly code: GithubSyncError, readonly retryAt: Date | null = null) { super(code); }
}

const pageSize = 100;
const origin = 'https://api.github.com';

export const githubConnector = {
  manifest: {
    kind: 'github', name: 'GitHub', auth: 'env', permissions: ['issues:read'], resources: ['issue'], mode: 'cloud',
  } as const,
  async *pull(repository: GithubRepository, cursor: Date | null, signal: AbortSignal, fetchPage = fetch) {
    const token = process.env.GITHUB_TOKEN?.trim();
    if (!token) throw new GithubPullError('token_missing');
    for (let page = 1; ; page += 1) {
      const url = new URL('/repos/' + repository.owner + '/' + repository.repo + '/issues', origin);
      url.search = new URLSearchParams({
        state: 'all', sort: 'updated', direction: 'asc', per_page: String(pageSize), page: String(page),
        // Replay the boundary second, since multiple issue updates can share it.
        ...(cursor && { since: new Date(cursor.getTime() - 1_000).toISOString() }),
      }).toString();
      let response: Response;
      try {
        response = await fetchPage(url, {
          signal, redirect: 'error',
          headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28' },
        });
      } catch {
        throw new GithubPullError(signal.aborted ? 'github_timeout' : 'github_unavailable');
      }
      if (!response.ok) {
        const remaining = response.headers.get('x-ratelimit-remaining');
        const retryHeader = response.headers.get('retry-after');
        const resetHeader = response.headers.get('x-ratelimit-reset');
        const retryAfter = retryHeader === null ? NaN : Number(retryHeader);
        const reset = resetHeader === null || remaining !== '0' ? NaN : Number(resetHeader) * 1000;
        const time = Math.max(
          Number.isFinite(retryAfter) ? Date.now() + retryAfter * 1000 : 0,
          Number.isFinite(reset) ? reset : 0,
        );
        let secondaryLimit = false;
        if (response.status === 403 && remaining !== '0' && retryHeader === null) {
          const body: unknown = await response.json().catch(() => null);
          secondaryLimit = Boolean(body && typeof body === 'object' && 'message' in body
            && typeof body.message === 'string' && /rate limit/i.test(body.message));
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
        if (response.status === 429 || (response.status === 403 && (remaining === '0' || retryHeader !== null || secondaryLimit))) {
          const retryAt = time > Date.now() && time < 8.64e15 ? new Date(time) : null;
          throw new GithubPullError('github_rate_limited', retryAt);
        }
        if (response.status === 401) throw new GithubPullError('github_unauthorized');
        if (response.status === 403 || response.status === 404) throw new GithubPullError('github_forbidden');
        throw new GithubPullError('github_unavailable');
      }
      let rows: unknown;
      try { rows = await response.json(); }
      catch { throw new GithubPullError(signal.aborted ? 'github_timeout' : 'github_invalid_response'); }
      if (!Array.isArray(rows) || rows.length > pageSize) throw new GithubPullError('github_invalid_response');
      const issues = rows.flatMap((row: unknown) => githubConnector.mapper(repository, row));
      yield issues;
      if (rows.length < pageSize) break;
    }
  },
  mapper(repository: GithubRepository, row: unknown): GithubIssue[] {
    if (!row || typeof row !== 'object') throw new GithubPullError('github_invalid_response');
    if ('pull_request' in row) return [];
    const issue = row as Record<string, unknown>;
    const labels = Array.isArray(issue.labels) ? issue.labels.map((label: unknown) => {
      if (typeof label === 'string') return label;
      return label && typeof label === 'object' && 'name' in label ? label.name : null;
    }) : null;
    const parsed = githubIssueSchema.safeParse({
      number: issue.number, title: issue.title, state: issue.state, updated_at: issue.updated_at,
      labels, url: 'https://github.com/' + repository.owner + '/' + repository.repo + '/issues/' + issue.number,
    });
    if (!parsed.success) throw new GithubPullError('github_invalid_response');
    // Reject an upstream echo of the authorization secret before creating any action payload.
    const token = process.env.GITHUB_TOKEN?.trim();
    if (token && [parsed.data.title, ...parsed.data.labels].some((text) => text.includes(token))) {
      throw new GithubPullError('github_invalid_response');
    }
    return [{ ...parsed.data, labels: [...new Set(parsed.data.labels)].sort() }];
  },
};
