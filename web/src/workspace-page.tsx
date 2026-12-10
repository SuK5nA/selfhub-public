import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  runDetailResponseSchema, workspaceEditLimit, workspaceExecCommands, workspaceVerifyCommands,
  type RunSummary, type Workspace, type WorkspaceBridge, type WorkspaceDiff, type WorkspaceEntry,
  type WorkspaceExecResult, type WorkspaceFile, type WorkspaceMatch, type WorkspaceSnapshot, type WorkspaceVerifyResult,
} from '@selfhub/shared';
import { confirmAction, desktopWorkspace, isOnline, onNetworkChange, onPageVisible } from './platform';
import type { ApiRequest } from './task-page';

function CommandOutput({ result }: { result: WorkspaceExecResult | WorkspaceVerifyResult }) {
  return <>
    <p role="status">
      退出码 {result.exit_code === null ? '无（已终止）' : result.exit_code} · 用时 {result.duration_ms} ms
      {result.timed_out && ' · 已超时终止'}
      {result.truncated && ' · 输出已截断'}
    </p>
    <pre className="term" aria-label="命令输出">{result.output || '（无输出）'}</pre>
  </>;
}

export function WorkspacePage({ request }: { request?: ApiRequest }) {
  const bridge = desktopWorkspace();
  return bridge ? <DesktopWorkspacePage bridge={bridge} request={request} /> : <section><h1>工作区</h1><p>请在 Selfhub 桌面客户端打开本地工作区。</p></section>;
}

function DesktopWorkspacePage({ bridge, request }: { bridge: WorkspaceBridge; request?: ApiRequest }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const targetRunId = searchParams.get('run') ?? '';
  const [runNotice, setRunNotice] = useState('');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [online, setOnline] = useState(isOnline);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cached, setCached] = useState(false);
  const [selected, setSelected] = useState('');
  const [directory, setDirectory] = useState('');
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [matches, setMatches] = useState<WorkspaceMatch[]>();
  const [preview, setPreview] = useState<WorkspaceFile>();
  const editablePreview = preview && preview.truncated === false
    && preview.fileBytes === preview.bytes && preview.fileBytes <= workspaceEditLimit && Boolean(preview.sha256);
  const [draft, setDraft] = useState<{ path: string; text: string; base?: string }>();
  const [patchDraft, setPatchDraft] = useState<{ path: string; base: string; oldText: string; newText: string }>();
  const [diff, setDiff] = useState<WorkspaceDiff>();
  const [snapshots, setSnapshots] = useState<WorkspaceSnapshot[]>([]);
  const [selectedSnapshots, setSelectedSnapshots] = useState<string[]>([]);
  const [batchStatus, setBatchStatus] = useState('');
  const [execCommand, setExecCommand] = useState<(typeof workspaceExecCommands)[number]>('git status');
  const [execResult, setExecResult] = useState<WorkspaceExecResult>();
  const [verifyCommand, setVerifyCommand] = useState<(typeof workspaceVerifyCommands)[number]>('node --test');
  const [verifyResult, setVerifyResult] = useState<WorkspaceVerifyResult>();
  const supportsWrite = typeof bridge.write === 'function';
  const supportsPatch = typeof bridge.patch === 'function';
  const supportsTier = typeof bridge.tier === 'function';
  const supportsSnapshots = typeof bridge.snapshots === 'function';
  const supportsRestoreBatch = typeof bridge.restoreBatch === 'function';
  const supportsExec = typeof bridge.exec === 'function';
  const supportsVerify = typeof bridge.verify === 'function';
  const canWrite = online && !cached && workspaces.find(({ id }) => id === selected)?.tier === 'write' && supportsWrite;

  const run = useCallback(async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (error) { setError(error instanceof Error ? error.message : '工作区操作失败'); }
    finally { setBusy(false); }
  }, []);

  const refresh = useCallback(async () => {
    const result = await bridge.workspaces();
    if (!result.ok) throw new Error(result.error.message);
    const rows = result.data.workspaces;
    setWorkspaces(rows);
    setCached(result.data.cached);
    setSelected((id) => rows.some((row) => row.id === id) ? id : '');
  }, [bridge]);

  useEffect(() => { void run(refresh); }, [refresh, run]);
  useEffect(() => onNetworkChange(() => setOnline(true), () => setOnline(false)), []);
  useEffect(() => onPageVisible(() => { if (isOnline()) void run(refresh); }), [refresh, run]);

  const loadSnapshots = useCallback(async (id: string) => {
    if (!bridge.snapshots) return [] as WorkspaceSnapshot[];
    const result = await bridge.snapshots(id);
    if (!result.ok) throw new Error(result.error.message);
    setSnapshots(result.data);
    setSelectedSnapshots((ids) => ids.filter((item) => result.data.some((row) => row.snapshot_id === item)));
    return result.data;
  }, [bridge]);

  const list = useCallback(async (id: string, path: string) => {
    const result = await bridge.list(id, path, 1);
    if (!result.ok) throw new Error(result.error.message);
    setSelected(id);
    setDirectory(path);
    setEntries(result.data.sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === 'directory' ? -1 : 1)));
    setMatches(undefined);
    setPreview(undefined);
    setDraft(undefined);
    setPatchDraft(undefined);
    setDiff(undefined);
    setSnapshots([]);
    setSelectedSnapshots([]);
    setBatchStatus('');
    const loadedSnapshots = await loadSnapshots(id);
    return loadedSnapshots;
  }, [bridge, loadSnapshots]);

  useEffect(() => {
    if (!targetRunId || !request || !workspaces.length || !online || cached) return;
    if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(targetRunId)) return;
    let active = true;
    void run(async () => {
      const response = await request('/api/runs/' + targetRunId);
      if (!response.ok || !active) return;
      const summary: RunSummary = runDetailResponseSchema.parse(await response.json()).data;
      if (!active || !summary.workspace_id || !workspaces.some((w) => w.id === summary.workspace_id)) return;
      const available = await list(summary.workspace_id, '');
      if (!active) return;
      const initialByPath = new Map<string, string>();
      for (const file of summary.changed_files) {
        const key = file.path.toLowerCase();
        if (!initialByPath.has(key)) initialByPath.set(key, file.snapshot_id);
      }
      const wanted = [...initialByPath.values()];
      const matched = wanted.filter((id) => available.some((snap) => snap.snapshot_id === id));
      setSelectedSnapshots(matched);
      const missing = wanted.length - matched.length;
      setRunNotice(
        matched.length
          ? `已按编码运行「${summary.title}」预选 ${matched.length} 个文件的运行前快照${missing ? `（另有 ${missing} 个快照已被清理）` : ''}，点「批量回滚所选」即可全部还原。`
          : `本次运行「${summary.title}」修改的初始快照已不在最近 50 条记录内。`,
      );
      setSearchParams((next) => {
        const copy = new URLSearchParams(next);
        copy.delete('run');
        return copy;
      }, { replace: true });
    });
    return () => { active = false; };
  }, [cached, list, online, request, run, setSearchParams, targetRunId, workspaces]);

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name') ?? '');
    const excludes = String(fields.get('excludes') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
    void run(async () => {
      const result = await bridge.register(name, excludes);
      if (!result.ok) throw new Error(result.error.message);
      if (!result.data) return;
      setWorkspaces((rows) => [result.data!, ...rows]);
      await list(result.data.id, '');
    });
  }

  function unregister(id: string) {
    void run(async () => {
      const result = await bridge.unregister(id);
      if (!result.ok) throw new Error(result.error.message);
      setWorkspaces((rows) => rows.filter((row) => row.id !== id));
      if (selected === id) {
        setSelected('');
        setEntries([]);
        setMatches(undefined);
        setPreview(undefined);
      }
    });
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const keyword = String(new FormData(event.currentTarget).get('keyword') ?? '').trim();
    void run(async () => {
      const result = await bridge.search(selected, directory, keyword);
      if (!result.ok) throw new Error(result.error.message);
      setMatches(result.data);
      setPreview(undefined);
    });
  }

  function read(path: string) {
    void run(async () => {
      const result = await bridge.read(selected, path);
      if (!result.ok) throw new Error(result.error.message);
      setPreview(result.data);
      setDraft(undefined);
      setPatchDraft(undefined);
      setDiff(undefined);
    });
  }

  function changeTier(row: Workspace) {
    if (!online || cached) return;
    const tier = row.tier === 'read' ? 'write' : 'read';
    if (tier === 'write' && !confirmAction('允许改写此目录的文件？AI 写入需经你批准。')) return;
    void run(async () => {
      const result = await bridge.tier(row.id, tier);
      if (!result.ok) throw new Error(result.error.message);
      await refresh();
      if (tier === 'read' && selected === row.id) { setDraft(undefined); setPatchDraft(undefined); }
    });
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || !draft || !isOnline() || !draft.path.trim()) return;
    const path = draft.path.trim();
    void run(async () => {
      const result = await bridge.write({ workspace_id: selected, path, text: draft.text,
        ...(draft.base && { base_sha256: draft.base }) });
      if (!result.ok) throw new Error(result.error.message);
      await list(selected, directory);
      setDiff(result.data.diff);
      const refreshed = await bridge.read(selected, path);
      if (!refreshed.ok) throw new Error('文件已保存，但重新读取预览失败。' + refreshed.error.message);
      setPreview(refreshed.data);
    });
  }

  function applyPatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || !supportsPatch || !patchDraft || !isOnline() || !patchDraft.oldText) return;
    const { path, base, oldText, newText } = patchDraft;
    void run(async () => {
      const result = await bridge.patch({
        workspace_id: selected, path, base_sha256: base, edits: [{ old_text: oldText, new_text: newText }],
      });
      if (!result.ok) throw new Error(result.error.message);
      await list(selected, directory);
      setDiff(result.data.diff);
      const refreshed = await bridge.read(selected, path);
      if (!refreshed.ok) throw new Error('局部替换已保存，但重新读取预览失败。' + refreshed.error.message);
      setPreview(refreshed.data);
    });
  }

  function restore(snapshot: WorkspaceSnapshot) {
    if (!canWrite || !isOnline() || !confirmAction('从此快照恢复？恢复前的文件也会保存为快照。')) return;
    void run(async () => {
      const current = await bridge.read(selected, snapshot.path);
      if (!current.ok) throw new Error(current.error.message);
      const result = await bridge.restore({ workspace_id: selected, snapshot_id: snapshot.snapshot_id,
        base_sha256: current.data.sha256 });
      if (!result.ok) throw new Error(result.error.message);
      await list(selected, directory);
      if (result.data.sha256) {
        const file = await bridge.read(selected, result.data.path);
        if (file.ok) setPreview(file.data);
      }
    });
  }

  function runCommand(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supportsExec || !selected || !isOnline()) return;
    const raw = String(new FormData(event.currentTarget).get('argv') ?? '').trim();
    // Split on whitespace only. No quote handling, glob expansion or variable substitution,
    // so the text can never turn into shell syntax.
    const argv = raw ? raw.split(/\s+/) : [];
    void run(async () => {
      const result = await bridge.exec({ workspace_id: selected, command: execCommand, argv });
      if (!result.ok) throw new Error(result.error.message);
      setExecResult(result.data);
    });
  }

  function runVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supportsVerify || !canWrite || !selected || !isOnline()) return;
    const raw = String(new FormData(event.currentTarget).get('argv') ?? '').trim();
    const argv = verifyCommand === 'node --test' && raw ? raw.split(/\s+/) : [];
    void run(async () => {
      const result = await bridge.verify({ workspace_id: selected, command: verifyCommand, argv });
      if (!result.ok) throw new Error(result.error.message);
      setVerifyResult(result.data);
    });
  }

  function toggleSnapshotSelection(snapshot: WorkspaceSnapshot) {
    setBatchStatus('');
    setSelectedSnapshots((current) => {
      if (current.includes(snapshot.snapshot_id)) return current.filter((id) => id !== snapshot.snapshot_id);
      const samePath = new Set(snapshots.filter((row) => row.path === snapshot.path).map((row) => row.snapshot_id));
      return [...current.filter((id) => !samePath.has(id)), snapshot.snapshot_id];
    });
  }

  function restoreSelectedBatch() {
    if (!supportsRestoreBatch || !canWrite || !isOnline() || !selectedSnapshots.length) return;
    const targets = snapshots.filter((row) => selectedSnapshots.includes(row.snapshot_id));
    if (!targets.length || !confirmAction(`批量回滚选中的 ${targets.length} 个文件？每个文件恢复前均会备份快照。`)) return;
    void run(async () => {
      const items = await Promise.all(targets.map(async (snap) => {
        const current = await bridge.read(selected, snap.path);
        if (current.ok) return { snapshot_id: snap.snapshot_id, base_sha256: current.data.sha256 };
        if (current.error.code === 'workspace_path_unavailable') return { snapshot_id: snap.snapshot_id, base_sha256: null };
        throw new Error(current.error.message);
      }));
      const result = await bridge.restoreBatch({ workspace_id: selected, items });
      if (!result.ok) throw new Error(result.error.message);
      await list(selected, directory);
      setBatchStatus(`已批量恢复 ${result.data.restored.length} 个文件。`);
    });
  }

  const activeWs = workspaces.find((w) => w.id === selected);

  return <section className="workspace-page col" style={{ gap: 14 }} aria-labelledby="workspace-heading" aria-busy={busy}>
    <div className="card row w">
      <h1 id="workspace-heading" style={{ margin: 0, fontSize: 18 }}>本地工作区</h1>
      {activeWs && (
        <>
          <span className="tag">{activeWs.name}</span>
          <span className={`tag ${activeWs.tier === 'write' ? 'y' : ''}`}>{activeWs.tier === 'write' ? '可写档' : '只读档'}</span>
        </>
      )}
      <span className="sp" />
      <button type="button" className="sm" disabled={busy || !online} onClick={() => void run(refresh)}>刷新登记</button>
    </div>

    {(!online || cached) && <p className="bar y" role="status">当前可浏览已加载的工作区。联网并刷新登记后可以添加或注销目录。</p>}
    {error && <p className="bar r" role="alert">{error}</p>}

    <details className="card" open>
      <summary className="fh" style={{ listStyle: 'none', cursor: 'pointer' }}>工作区列表与登记（{workspaces.length}）</summary>
      <div className="col" style={{ marginTop: 12 }}>
        <form className="row w" onSubmit={register}>
          <input id="workspace-name" name="name" aria-label="名称（选填）" placeholder="工作区名称（选填）" maxLength={100} style={{ flex: 1, minWidth: 160 }} />
          <input id="workspace-excludes" name="excludes" aria-label="排除的文件或目录名（逗号分隔）" placeholder="排除目录（逗号分隔，如 node_modules）" maxLength={1024} style={{ flex: 2, minWidth: 200 }} />
          <button type="submit" className="p sm" disabled={busy || !online || cached}>选择并登记目录</button>
        </form>
        {workspaces.length > 0 && <ul className="col" style={{ listStyle: 'none', padding: 0, margin: 0 }} aria-label="已登记工作区">
          {workspaces.map((row) => <li key={row.id} className={`item row w${row.id === selected ? ' on' : ''}`} style={{ border: '1px solid var(--bd)', borderRadius: 14 }}>
            <div className="sp" style={{ minWidth: 0 }}>
              <div className="row w">
                <strong>{row.name}</strong>
                <span className={`tag ${row.tier === 'write' ? 'y' : ''}`}>{row.tier === 'write' ? '可写' : '只读'}</span>
              </div>
              <div className="mut" style={{ overflowWrap: 'anywhere' }}>{row.path}</div>
            </div>
            <div className="row w">
              <button type="button" className="p sm" disabled={busy} onClick={() => void run(() => list(row.id, ''))}>浏览</button>
              {supportsTier && <button type="button" className="sm" disabled={busy || !online || cached} onClick={() => changeTier(row)}>
                {row.tier === 'write' ? '改为只读' : '启用写入'}</button>}
              <button type="button" className="sm d" disabled={busy || !online || cached} onClick={() => unregister(row.id)}>注销</button>
            </div>
          </li>)}
        </ul>}
      </div>
    </details>

    {selected && <>
      <div className="grid2" style={{ gridTemplateColumns: '280px 1fr' }}>
        {/* 左侧：目录树与搜索 */}
        <div className="card col" style={{ gap: 10 }}>
          <div className="row w">
            <strong className="sp" style={{ overflowWrap: 'anywhere' }}>{directory || '工作区根目录'}</strong>
            {directory && <button type="button" className="sm" disabled={busy}
              onClick={() => void run(() => list(selected, directory.split('/').slice(0, -1).join('/')))}>上级</button>}
            {supportsWrite && <button type="button" className="p sm" disabled={!canWrite || busy}
              onClick={() => { setPreview(undefined); setDiff(undefined); setPatchDraft(undefined); setDraft({ path: directory ? directory + '/' : '', text: '' }); }}>
              新建</button>}
          </div>
          <form className="row" onSubmit={search}>
            <input id="workspace-keyword" name="keyword" aria-label="搜索当前目录的文件内容" placeholder="🔍 搜索文件内容…" required maxLength={200} />
            <button type="submit" className="sm" disabled={busy}>搜索</button>
          </form>
          {matches && <div className="row">
            <span className="mut sp" role="status">找到 {matches.length} 条匹配</span>
            <button type="button" className="sm" disabled={busy} onClick={() => setMatches(undefined)}>返回目录</button>
          </div>}
          {matches ? <ul className="tree" style={{ listStyle: 'none', padding: 0, margin: 0 }} aria-label="搜索结果">
            {matches.map((match) => <li key={match.path + ':' + match.line}>
              <button type="button" disabled={busy} onClick={() => read(match.path)}>{match.path}:{match.line}</button>
              <div className="mut" style={{ paddingLeft: 8 }}>{match.excerpt}</div>
            </li>)}
          </ul> : <ul className="tree" style={{ listStyle: 'none', padding: 0, margin: 0 }} aria-label="目录内容">
            {entries.map((entry) => <li key={entry.path}>
              <button type="button" className={preview?.path === entry.path ? 'on' : ''} disabled={busy}
                onClick={() => entry.kind === 'directory' ? void run(() => list(selected, entry.path)) : read(entry.path)}>
                {entry.kind === 'directory' ? '📁 ' : '📄 '}{entry.path.split('/').at(-1)}{entry.kind === 'directory' && '/'}
              </button>
            </li>)}
          </ul>}
        </div>

        {/* 右侧：文件预览 / 编辑 / 局部替换 */}
        <div className="card col" style={{ gap: 10 }}>
          {!preview && !draft && !patchDraft && <div className="mut" style={{ padding: '24px 8px' }}>选择左侧文件查看内容或进行编辑</div>}
          {preview && !draft && !patchDraft && <>
            <div className="row w">
              <strong className="sp" style={{ overflowWrap: 'anywhere' }}>{preview.path}</strong>
              <button type="button" className="sm" onClick={() => {
                const selection = globalThis.getSelection?.()?.toString().trim() ?? '';
                const excerpt = (selection || preview.text.split(/\r?\n/).slice(0, 60).join('\n')).slice(0, 3500);
                void navigate('/ai', { state: { workspaceId: selected, filePath: preview.path, excerpt } });
              }}>✨ 带入 AI 提问</button>
              {supportsWrite && <button type="button" className="sm" disabled={!canWrite || busy || !editablePreview}
                onClick={() => { if (editablePreview) setDraft({ path: preview.path, text: preview.text, base: preview.sha256 }); }}>编辑文件</button>}
              {supportsPatch && <button type="button" className="p sm" disabled={!canWrite || busy || !preview.sha256}
                onClick={() => setPatchDraft({ path: preview.path, base: preview.sha256, oldText: '', newText: '' })}>局部替换</button>}
            </div>
            {supportsWrite && !editablePreview && <div className="bar b">文件较大（超过 40 KiB 不可整篇编辑{supportsPatch ? '，可使用局部替换或在本地编辑' : '，请在本地编辑'}）。</div>}
            <pre className="code">{preview.text}</pre>
          </>}
          {patchDraft && <form className="col" onSubmit={applyPatch} aria-label="局部替换">
            <div className="row"><strong className="sp">✎ 局部替换：{patchDraft.path}</strong></div>
            <label className="mut" htmlFor="workspace-patch-old">待替换的原文本片段（须在文件中唯一匹配）</label>
            <textarea id="workspace-patch-old" rows={5} maxLength={64 * 1024} value={patchDraft.oldText} disabled={!canWrite || busy}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 12.5 }}
              onChange={(event) => setPatchDraft({ ...patchDraft, oldText: event.target.value })} required />
            <label className="mut" htmlFor="workspace-patch-new">替换为</label>
            <textarea id="workspace-patch-new" rows={5} maxLength={64 * 1024} value={patchDraft.newText} disabled={!canWrite || busy}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 12.5 }}
              onChange={(event) => setPatchDraft({ ...patchDraft, newText: event.target.value })} />
            <div className="row">
              <button type="submit" className="p sm" disabled={!canWrite || busy}>提交替换</button>
              <button type="button" className="sm" disabled={busy} onClick={() => setPatchDraft(undefined)}>取消替换</button>
            </div>
          </form>}
          {draft && <form className="col" onSubmit={save}>
            <label className="mut" htmlFor="workspace-file-path">文件相对路径</label>
            <input id="workspace-file-path" maxLength={1024} value={draft.path} readOnly={draft.base !== undefined}
              onChange={(event) => setDraft({ ...draft, path: event.target.value })} required />
            <label className="mut" htmlFor="workspace-file-text">文件正文</label>
            <textarea id="workspace-file-text" rows={12} maxLength={256 * 1024} value={draft.text} disabled={!canWrite || busy}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 12.5 }}
              onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
            <div className="row">
              <button type="submit" className="p sm" disabled={!canWrite || busy}>保存文件</button>
              <button type="button" className="sm" disabled={busy} onClick={() => setDraft(undefined)}>取消编辑</button>
            </div>
          </form>}
        </div>
      </div>

      {diff && <details className="card" open aria-label="文件差异">
        <summary className="fh" style={{ listStyle: 'none', cursor: 'pointer' }}>
          <span>文件差异</span>
          <span className="tag g">+{diff.added}</span>
          <span className="tag r">−{diff.removed}</span>
          {diff.truncated && <span className="tag y">已截断</span>}
        </summary>
        <div className="diff" style={{ marginTop: 10 }}>
          {diff.rows.map(({ kind, text }, index) => (
            <div className={kind} key={index}>{kind === 'add' ? '+' : kind === 'remove' ? '−' : ' '}{text}</div>
          ))}
        </div>
      </details>}

      {(supportsExec || supportsVerify) && <div className="grid2">
        {supportsExec && <details className="card">
          <summary className="fh" style={{ listStyle: 'none', cursor: 'pointer' }}>运行只读命令</summary>
          <form className="col" style={{ marginTop: 10 }} onSubmit={runCommand} aria-label="运行只读命令">
            <div className="mut">仅支持 {workspaceExecCommands.join('、')}。参数按数组传递，不经过 shell。</div>
            <div className="row">
              <select id="workspace-exec-command" aria-label="命令" value={execCommand} disabled={busy} style={{ width: 'auto' }}
                onChange={(event) => { setExecCommand(event.target.value as typeof execCommand); setExecResult(undefined); }}>
                {workspaceExecCommands.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              <input id="workspace-exec-argv" name="argv" aria-label="参数" maxLength={200} disabled={busy || execCommand === 'git status'}
                placeholder={execCommand === 'git status' ? '不接受参数' : execCommand === 'rg' ? '例如：TODO src' : execCommand === 'git show' ? '例如：HEAD~1 src/index.ts' : '例如：src（可留空）'} />
              <button type="submit" className="p sm" disabled={busy || !online}>▶ 运行</button>
              {execResult && <button type="button" className="sm" disabled={busy} onClick={() => setExecResult(undefined)}>清除</button>}
            </div>
            {execResult && <CommandOutput result={execResult} />}
          </form>
        </details>}

        {supportsVerify && <details className="card">
          <summary className="fh" style={{ listStyle: 'none', cursor: 'pointer' }}>受控验证区（需可写档）</summary>
          <form className="col" style={{ marginTop: 10 }} onSubmit={runVerify} aria-label="运行受控验证命令">
            <div className="mut">仅限白名单测试/构建入口，自动隔离凭据并限时 15 秒。</div>
            <div className="row">
              <select id="workspace-verify-command" aria-label="验证命令" value={verifyCommand} disabled={busy || !canWrite} style={{ width: 'auto' }}
                onChange={(event) => { setVerifyCommand(event.target.value as typeof verifyCommand); setVerifyResult(undefined); }}>
                {workspaceVerifyCommands.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              <input id="workspace-verify-argv" name="argv" aria-label="测试路径参数" maxLength={200}
                disabled={busy || !canWrite || verifyCommand !== 'node --test'}
                placeholder={verifyCommand === 'node --test' ? '例如：test/app.test.mjs' : '不接受参数'} />
              <button type="submit" className="p sm" disabled={busy || !canWrite}>▶ 运行验证</button>
              {verifyResult && <button type="button" className="sm" disabled={busy} onClick={() => setVerifyResult(undefined)}>清除</button>}
            </div>
            {verifyResult && <CommandOutput result={verifyResult} />}
          </form>
        </details>}
      </div>}

      {supportsSnapshots && <details className="card" open={Boolean(runNotice) || selectedSnapshots.length > 0} aria-label="最近快照">
        <summary className="fh" style={{ listStyle: 'none', cursor: 'pointer' }}>快照与批量回滚（{snapshots.length}）</summary>
        <div className="col" style={{ marginTop: 10 }}>
          <div className="row w">
            {supportsRestoreBatch && selectedSnapshots.length > 0 && <button type="button" className="d sm" disabled={!canWrite || busy}
              onClick={restoreSelectedBatch}>批量回滚所选（{selectedSnapshots.length}）</button>}
            <button type="button" className="sm" disabled={busy} onClick={() => void run(() => loadSnapshots(selected))}>刷新快照</button>
          </div>
          {batchStatus && <p className="bar b" role="status">{batchStatus}</p>}
          {runNotice && <p className="bar b" role="status">{runNotice}</p>}
          {!snapshots.length && <p className="mut">暂无快照。</p>}
          <ul className="col" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {snapshots.map((snapshot) => <li key={snapshot.snapshot_id} className="item row w" style={{ border: '1px solid var(--bd)', borderRadius: 12 }}>
              {supportsRestoreBatch && <input type="checkbox" aria-label={`选择快照 ${snapshot.path}`}
                checked={selectedSnapshots.includes(snapshot.snapshot_id)}
                disabled={!canWrite || busy}
                onChange={() => toggleSnapshotSelection(snapshot)} />}
              <div className="sp" style={{ minWidth: 0 }}>
                <strong>{snapshot.path}</strong>
                <div className="mut">{new Date(snapshot.created_at).toLocaleString()} · {snapshot.reason === 'write' ? '写入前' : '恢复前'}</div>
              </div>
              <button type="button" className="sm" disabled={!canWrite || busy} onClick={() => restore(snapshot)}>回滚</button>
            </li>)}
          </ul>
        </div>
      </details>}
    </>}
  </section>;
}
