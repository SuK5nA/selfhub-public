import { useEffect, useRef, useState, type FormEvent } from 'react';
import { connectorStatusResponseSchema, githubIssueListResponseSchema, githubRepositorySchema } from '@selfhub/shared';
import { isOnline } from './platform';
import { jsonPost, useOnline, type ApiRequest } from './task-page';

type Connector = ReturnType<typeof connectorStatusResponseSchema.parse>['data'];
type Issue = ReturnType<typeof githubIssueListResponseSchema.parse>['data']['issues'][number];
const errors = {
  token_missing: '服务端尚未配置 GitHub 只读凭证。',
  github_unauthorized: 'GitHub 拒绝了凭证。',
  github_forbidden: '没有权限读取该仓库，或仓库不存在。',
  github_rate_limited: 'GitHub 请求已限流，将稍后重试。',
  github_unavailable: 'GitHub 暂不可用。',
  github_invalid_response: 'GitHub 返回的 Issue 格式无效。',
  github_timeout: 'GitHub 同步超时。',
  sync_failed: '同步失败。',
};

export function ConnectorPage({ request }: { request: ApiRequest }) {
  const [connector, setConnector] = useState<Connector>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const online = useOnline();
  const snapshot = useRef<string>();

  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    snapshot.current = undefined;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const status = connectorStatusResponseSchema.parse(await (await request('/api/connectors', { signal })).json()).data;
        if (signal.aborted) return;
        setConnector(status);
        setLoaded(true);
        const key = JSON.stringify([status?.repository, status?.last_sync_at, status?.last_error]);
        if (snapshot.current !== key) {
          const result = githubIssueListResponseSchema.parse(await (await request('/api/connectors/issues', { signal })).json()).data;
          if (signal.aborted) return;
          setIssues(result.issues);
          setCursor(result.next_before);
          snapshot.current = key;
        }
        setReadError('');
      } catch {
        if (!signal.aborted) setReadError('读取连接器状态失败。');
      } finally {
        loading = false;
      }
    }
    void load();
    const timer = globalThis.setInterval(() => void load(), 3000);
    return () => {
      controller.abort();
      globalThis.clearInterval(timer);
    };
  }, [request, online, refresh]);

  async function action(name: 'connect' | 'sync' | 'disconnect', body?: unknown) {
    if (busy || !isOnline()) return;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      const response = await request('/api/connectors/' + name, jsonPost(body));
      if (!response.ok) {
        const result = await response.json() as { error?: { message?: string } };
        throw new Error(result.error?.message ?? '连接器操作失败。');
      }
      if (name === 'sync') setNotice('已请求同步，请查看状态。');
      setRefresh((value) => value + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '连接器操作失败。');
    } finally { setBusy(false); }
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const result = githubRepositorySchema.safeParse({ owner: fields.get('owner'), repo: fields.get('repo') });
    if (result.success) void action('connect', result.data);
    else setActionError('请输入有效的仓库所有者和仓库名。');
  }

  async function more() {
    if (!cursor || busy || !isOnline()) return;
    const firstPage = snapshot.current;
    setBusy(true);
    try {
      const response = await request('/api/connectors/issues?before=' + encodeURIComponent(cursor));
      const result = githubIssueListResponseSchema.parse(await response.json()).data;
      if (firstPage !== snapshot.current) return;
      setIssues((current) => [...current, ...result.issues]);
      setCursor(result.next_before);
    } catch { setReadError('下一页读取失败。'); }
    finally { setBusy(false); }
  }

  return <section className="workspace-page col" style={{ gap: 14 }}>
    <header className="row"><h1 style={{ margin: 0, fontSize: 18 }}>连接器</h1></header>
    {!online && <p className="bar y" role="status">离线，仅可查看。</p>}
    {(readError || actionError) && <p role="alert" className="bar r">{actionError || readError}</p>}

    <section className="card col" aria-label="GitHub 连接器">
      <div className="row w">
        <span style={{ fontSize: 24 }} aria-hidden="true">🐙</span>
        <div className="sp" style={{ minWidth: 0 }}>
          <strong>GitHub{connector ? ` · ${connector.repository.owner}/${connector.repository.repo}` : ''}</strong>
          <div className="mut">
            上次同步 {connector?.last_sync_at
              ? <time dateTime={connector.last_sync_at}>{new Date(connector.last_sync_at).toLocaleString()}</time> : '暂无'}
            {connector?.next_sync_at && connector.status !== 'running' && (
              <> · 下次同步 <time dateTime={connector.next_sync_at}>{new Date(connector.next_sync_at).toLocaleString()}</time></>
            )}
          </div>
        </div>
        {connector && (
          <span className={`tag ${!connector.enabled ? '' : connector.status === 'running' ? 'b' : connector.status === 'retry' ? 'y' : 'g'}`}>
            {!connector.enabled ? '已断开' : connector.status === 'running' ? '同步中' : connector.status === 'retry' ? '等待重试' : '已连接'}
          </span>
        )}
      </div>
      {connector?.last_error && <p className="bar r">{errors[connector.last_error]}</p>}
      {connector?.enabled ? <div className="row">
        <button type="button" className="p sm" disabled={!online || busy || connector.status === 'running' || connector.status === 'retry'}
          onClick={() => void action('sync')}>立即同步</button>
        <button type="button" className="sm d" disabled={!online || busy} onClick={() => void action('disconnect')}>断开</button>
      </div> : loaded && <form className="row w" onSubmit={connect}
        key={connector ? connector.repository.owner + '/' + connector.repository.repo : 'new'}>
        <input name="owner" aria-label="仓库所有者" placeholder="仓库所有者" required maxLength={39} defaultValue={connector?.repository.owner} disabled={!online || busy} style={{ flex: 1, minWidth: 150 }} />
        <input name="repo" aria-label="仓库名" placeholder="仓库名" required maxLength={100} defaultValue={connector?.repository.repo} disabled={!online || busy} style={{ flex: 1, minWidth: 150 }} />
        <button type="submit" className="p sm" disabled={!online || busy}>连接仓库</button>
      </form>}
      {notice && <p className="bar b" role="status">{notice}</p>}
    </section>

    {connector && <section className="card col" aria-label="已导入的 Issue">
      <h2 style={{ margin: 0, fontSize: 15 }}>已导入的 Issue（{issues.length}）</h2>
      {!issues.length && <p className="mut">暂无 Issue。</p>}
      <ul className="col" style={{ listStyle: 'none', padding: 0, margin: 0 }}>{issues.map((issue) => <li className="item" style={{ border: '1px solid var(--bd)', borderRadius: 12 }} key={issue.number}>
        <div className="row w">
          <a href={issue.url} target="_blank" rel="noopener noreferrer" className="sp" style={{ color: 'var(--tx)', textDecoration: 'none', fontWeight: 600 }}>
            #{issue.number} {issue.title}
          </a>
          <span className={`tag ${issue.state === 'open' ? 'g' : ''}`}>{issue.state === 'open' ? '打开' : '关闭'}</span>
        </div>
        <div className="mut" style={{ marginTop: 4 }}>
          版本 {issue.version}{issue.labels.length > 0 && ' · ' + issue.labels.join('、')}
        </div>
      </li>)}</ul>
      {cursor && <div><button type="button" className="sm" disabled={!online || busy} onClick={() => void more()}>加载更多</button></div>}
    </section>}
  </section>;
}
