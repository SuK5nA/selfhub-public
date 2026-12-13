import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  budgetSummarySchema, chatFrameSchema, chatHistorySchema, chatThreadSchema, chatThreadsSchema,
  modelProfileListResponseSchema, runDetailResponseSchema, runListResponseSchema, sseData,
  type BudgetSummary, type ChatFrame, type LocalModelErrorCode, type LocalModelMessage,
  type ModelProfileSummary, type RunSummary,
} from '@selfhub/shared';
import { Link, useLocation } from 'react-router';
import { triggerShellStatusRefresh } from './app';
import { triggerCardsRefresh } from './float-dock';
import { Icon } from './icons';
import { triggerThemeRefresh } from './theme-preset';
import { confirmAction, desktopLocalModel, desktopWorkspace, isOnline } from './platform';
import { jsonPost, useOnline, type ApiRequest } from './task-page';

type History = ReturnType<typeof chatHistorySchema.parse>['data'];
type Thread = ReturnType<typeof chatThreadsSchema.parse>['data'][number];

const runStatusLabels: Record<RunSummary['status'], string> = {
  running: '运行中',
  waiting_approval: '等待审批',
  completed: '已完成',
  failed: '运行失败',
  aborted: '已中断',
  limit_reached: '已触及安全上限',
};

const localErrors: Record<LocalModelErrorCode, string> = {
  local_model_offline: '本地模型服务未启动。',
  local_model_http: '本地模型服务请求失败。',
  local_model_timeout: '本地模型响应超时。',
  local_model_aborted: '已取消本地回答。',
  local_model_empty: '本地模型没有返回回答。',
  local_model_invalid: '本地对话格式无效或超出长度限制。',
  local_model_forbidden: '当前页面无法使用本地模型。',
  local_model_busy: '本地模型正在处理上一条消息。',
};

function renderMessageNodes(text: string): ReactNode {
  const pattern = /\[([^\]\n]+)\]\((\/(?:cards|settings|activity|notes|tasks|services|workspaces|ai)(?:[?#][^\s)]*)?)\)|(^|[\s(])(\/(?:cards|settings|activity|workspaces))(?!\w)/g;
  const parts: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const prefix = match[3] ?? '';
    const route = match[2] ?? match[4] ?? '';
    const label = match[1] ?? route;
    if (start > last) parts.push(text.slice(last, start));
    if (prefix) parts.push(prefix);
    parts.push(<Link key={key++} to={route}>{label}</Link>);
    last = start + match[0].length;
  }
  if (last === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function localMessages(history: History['messages'], message: string) {
  const messages: LocalModelMessage[] = [{ role: 'user', content: message }];
  let remaining = 60_000 - message.length;
  for (const { role, text } of history.slice(-19).reverse()) {
    if (!text.trim() || text.length > remaining) break;
    messages.push({ role, content: text });
    remaining -= text.length;
  }
  return messages.reverse();
}

function buildLineDiff(oldText: string, newText: string): Array<{ kind: 'context' | 'add' | 'remove'; text: string }> {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const rows: Array<{ kind: 'context' | 'add' | 'remove'; text: string }> = [];
  for (let i = Math.max(0, start - 2); i < start; i++) rows.push({ kind: 'context', text: a[i] ?? '' });
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length * midB.length <= 40_000) {
    const dp: number[][] = Array.from({ length: midA.length + 1 }, () => new Array<number>(midB.length + 1).fill(0));
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        const rowDp = dp[i]!;
        const nextRowDp = dp[i + 1]!;
        rowDp[j] = midA[i] === midB[j] ? (nextRowDp[j + 1] ?? 0) + 1 : Math.max(nextRowDp[j] ?? 0, rowDp[j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) { rows.push({ kind: 'context', text: midA[i++] ?? '' }); j++; }
      else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) rows.push({ kind: 'remove', text: midA[i++] ?? '' });
      else rows.push({ kind: 'add', text: midB[j++] ?? '' });
    }
    while (i < midA.length) rows.push({ kind: 'remove', text: midA[i++] ?? '' });
    while (j < midB.length) rows.push({ kind: 'add', text: midB[j++] ?? '' });
  } else {
    for (const line of midA) rows.push({ kind: 'remove', text: line });
    for (const line of midB) rows.push({ kind: 'add', text: line });
  }
  for (let i = endA + 1; i <= Math.min(a.length - 1, endA + 2); i++) rows.push({ kind: 'context', text: a[i] ?? '' });
  return rows;
}

function ApprovalPreview({ action, params }: { action: string; params: Record<string, unknown> }) {
  const path = typeof params.path === 'string' ? params.path : undefined;
  const diffRows = action === 'workspace.patch' && typeof params.old_text === 'string' && typeof params.new_text === 'string'
    ? buildLineDiff(params.old_text, params.new_text) : undefined;
  const writeContent = action === 'workspace.write' && typeof params.content === 'string' ? params.content : undefined;
  const verifyCmd = action === 'workspace.verify' && typeof params.command === 'string'
    ? `$ ${params.command}${Array.isArray(params.argv) && params.argv.length ? ' ' + params.argv.join(' ') : ''}`
    : undefined;

  return (
    <div className="col" style={{ gap: 8 }}>
      {path && <div className="mut" style={{ fontSize: 12 }}>目标文件：<code>{path}</code></div>}
      {diffRows && (
        <div className="diff" aria-label="修改差异预览">
          {diffRows.map((row, idx) => (
            <div className={row.kind} key={idx}>
              {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '}{row.text}
            </div>
          ))}
        </div>
      )}
      {writeContent !== undefined && (
        <pre className="code">{writeContent.split(/\r?\n/).slice(0, 40).join('\n')}</pre>
      )}
      {verifyCmd && <pre className="term" style={{ minHeight: 0, padding: '8px 12px' }}>{verifyCmd}</pre>}
      <details className="fold">
        <summary>查看原始参数</summary>
        <pre className="js" style={{ marginTop: 6 }}>{JSON.stringify(params, null, 2)}</pre>
      </details>
    </div>
  );
}

export function AiPanel({ request, page, noteId, offline = false }: {
  request: ApiRequest; page: string; noteId?: string; offline?: boolean;
}) {
  const location = useLocation();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadId, setThreadId] = useState('');
  const [history, setHistory] = useState<History>({ messages: [], usage: [], runs: [] });
  const [prompt, setPrompt] = useState('');
  const [workspace, setWorkspace] = useState(false);
  const [workspaces, setWorkspaces] = useState<Array<{ workspace_id: string; name: string; online: boolean }>>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [fileContext, setFileContext] = useState<{ path?: string; excerpt?: string }>();
  const [selectedMode, setMode] = useState<'cloud' | 'local'>('cloud');
  const mode = offline ? 'local' : selectedMode;
  const local = desktopLocalModel();
  const [localGenerating, setLocalGenerating] = useState(false);
  const [localStatus, setLocalStatus] = useState('');
  const [sent, setSent] = useState('');
  const [text, setText] = useState('');
  const [tools, setTools] = useState<Extract<ChatFrame, { type: 'tool' }>[]>([]);
  const [liveOutput, setLiveOutput] = useState<{ name: string; text: string }>();
  const [activeRun, setActiveRun] = useState<RunSummary>();
  const [recentRuns, setRecentRuns] = useState<RunSummary[]>([]);
  const [budget, setBudget] = useState<BudgetSummary>();
  const [modelProfiles, setModelProfiles] = useState<ModelProfileSummary[]>([]);
  const [selectedModelProfileId, setSelectedModelProfileId] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [decidedIds, setDecidedIds] = useState<string[]>([]);
  const [reviewing, setReviewing] = useState(false);
  const [rollbackNotice, setRollbackNotice] = useState('');
  const [rollingBack, setRollingBack] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const connected = useOnline();
  const online = connected && !offline;
  const hasDesktopWorkspace = Boolean(desktopWorkspace());
  const active = useRef<AbortController>();
  const localTurn = useRef<{ id: string; stop(): void }>();
  const selection = useRef<AbortController>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const threadLink = noteId ? '/notes/' + noteId : undefined;

  async function readHistory(id: string, signal: AbortSignal) {
    const response = await request('/api/chat/threads/' + id, { signal });
    return chatHistorySchema.parse(await response.json()).data;
  }

  const loadModelProfiles = useCallback(async (signal?: AbortSignal, preferredId?: string) => {
    const res = await request('/api/model-profiles', { signal }).catch(() => undefined);
    if (!res?.ok || signal?.aborted) return;
    const parsed = modelProfileListResponseSchema.safeParse(await res.json());
    if (!parsed.success || signal?.aborted) return;
    const { profiles } = parsed.data.data;
    setModelProfiles(profiles);
    setSelectedModelProfileId((current) => {
      if (preferredId && profiles.some((p) => p.id === preferredId)) return preferredId;
      if (current && profiles.some((p) => p.id === current)) return current;
      return profiles.find((p) => p.is_default)?.id ?? profiles[0]?.id ?? '';
    });
  }, [request]);

  const refreshBudget = useCallback(async (signal?: AbortSignal) => {
    const budgetRes = await request('/api/budget', { signal }).catch(() => undefined);
    if (!budgetRes?.ok || signal?.aborted) return;
    const parsedBudget = budgetSummarySchema.safeParse((await budgetRes.json() as { data?: unknown }).data);
    if (parsedBudget.success) setBudget(parsedBudget.data);
  }, [request]);

  const loadThreads = useCallback(async (signal: AbortSignal) => {
    const [threadRes, runRes] = await Promise.all([
      request('/api/chat/threads', { signal }),
      request('/api/runs', { signal }).catch(() => undefined),
      refreshBudget(signal),
      loadModelProfiles(signal),
    ]);
    const result = chatThreadsSchema.parse(await threadRes.json());
    if (!signal.aborted) {
      setThreads((existing) => [
        ...existing.filter(({ id }) => !result.data.some((thread) => thread.id === id)), ...result.data,
      ]);
      if (runRes?.ok) {
        const runs = runListResponseSchema.parse(await runRes.json()).data.runs;
        setRecentRuns(runs);
      }
    }
  }, [loadModelProfiles, refreshBudget, request]);

  useEffect(() => {
    if (offline) return;
    const controller = new AbortController();
    void loadThreads(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('会话列表读取失败。');
    });
    return () => {
      controller.abort();
      active.current?.abort();
      selection.current?.abort();
    };
  }, [loadThreads, offline]);

  useEffect(() => {
    const state = location.state as {
      workspaceId?: string;
      filePath?: string;
      excerpt?: string;
      prefillPrompt?: string;
      startNewThread?: boolean;
    } | null;
    if (!state) return;
    if (state.startNewThread) {
      setThreadId('');
      setHistory({ messages: [], usage: [], runs: [] });
      setSent('');
      setText('');
      setTools([]);
      setLiveOutput(undefined);
      setActiveRun(undefined);
      setDecidedIds([]);
      setError('');
    }
    if (state.workspaceId) {
      setSelectedWorkspaceId(state.workspaceId);
      setWorkspace(true);
    }
    if (state.filePath || state.excerpt) {
      setFileContext({ path: state.filePath, excerpt: state.excerpt });
    }
    if (state.prefillPrompt) {
      setPrompt(state.prefillPrompt);
    }
  }, [location.state]);

  useEffect(() => {
    if (offline || !online || mode !== 'cloud') return;
    const controller = new AbortController();
    void request('/api/actions/workspace.catalog', { ...jsonPost({}), signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const body = await res.json() as { ok?: boolean; data?: { workspaces?: Array<{ workspace_id: string; name: string; online: boolean }> } };
        if (!controller.signal.aborted && body.ok && Array.isArray(body.data?.workspaces)) {
          setWorkspaces(body.data.workspaces);
        }
      })
      .catch(() => {
        const bridge = desktopWorkspace();
        if (!bridge || controller.signal.aborted) return;
        void bridge.workspaces().then((reply) => {
          if (!controller.signal.aborted && reply.ok) {
            setWorkspaces(reply.data.workspaces.map((w) => ({ workspace_id: w.id, name: w.name, online: true })));
          }
        }).catch(() => {});
      });
    return () => controller.abort();
  }, [mode, offline, online, request]);

  useEffect(() => {
    if (scrollRef.current && (text || sent || liveOutput || activeRun)) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [text, sent, liveOutput, activeRun]);

  async function select(id: string) {
    if (active.current && !localTurn.current) return;
    if (localTurn.current) {
      localTurn.current.stop();
      localTurn.current = undefined;
      active.current = undefined;
      setLocalGenerating(false);
      setBusy(false);
    }
    selection.current?.abort();
    setThreadId(id);
    setHistory({ messages: [], usage: [], runs: [] });
    setSent('');
    setText('');
    setTools([]);
    setLiveOutput(undefined);
    setActiveRun(undefined);
    setDecidedIds([]);
    setError('');
    setLoading(Boolean(id));
    if (!id) return;
    const controller = new AbortController();
    selection.current = controller;
    try {
      const result = await readHistory(id, controller.signal);
      if (!controller.signal.aborted) setHistory(result);
    } catch { if (!controller.signal.aborted) setError('会话读取失败。'); }
    finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function chooseMode(value: 'cloud' | 'local') {
    setMode(value);
    setTools([]);
    setError('');
    if (value !== 'local' || !local) return;
    setLocalStatus('正在检查本地模型…');
    void local.status().then((status) => setLocalStatus(status.ready ? '本地模型就绪'
      : localErrors[status.error ?? 'local_model_offline'])).catch(() => setLocalStatus(localErrors.local_model_http));
  }

  async function sendLocal(message: string, controller: AbortController) {
    if (!local) return;
    const signal = controller.signal;
    const requestId = crypto.randomUUID();
    const abort = () => { void local.abort(requestId).catch(() => {}); };
    localTurn.current = { id: requestId, stop: () => controller.abort() };
    signal.addEventListener('abort', abort, { once: true });
    setLocalGenerating(true);
    let answered = false;
    let errorCode: LocalModelErrorCode = 'local_model_http';
    try {
      const result = await local.chat(requestId, localMessages(history.messages, message), (delta) => {
        if (!signal.aborted) setText((current) => current + delta);
      });
      signal.throwIfAborted();
      if (!result.ok) {
        errorCode = result.error;
        throw new Error(errorCode);
      }
      answered = true;
      localTurn.current = undefined;
      setLocalGenerating(false);
      setText(result.reply);
      const response = await request('/api/actions/chat.record', {
        ...jsonPost({ ...(threadId && { thread_id: threadId }), message, reply: result.reply,
          ...(result.usage && { usage: result.usage }) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) throw new Error('保存失败');
      const thread = chatThreadSchema.parse((await response.json()).data);
      if (signal.aborted) return;
      setThreadId(thread.id);
      setThreads((current) => current.some(({ id }) => id === thread.id) ? current : [thread, ...current]);
      try {
        const saved = await readHistory(thread.id, signal);
        if (!signal.aborted) {
          setHistory(saved);
          setSent('');
          setText('');
        }
      } catch {
        if (!signal.aborted) setError('回答已保存，暂时无法刷新会话。');
      }
    } catch {
      if (active.current !== controller) return;
      if (answered) {
        if (!signal.aborted) setError('回答已生成，但保存失败。');
      } else {
        setError(localErrors[signal.aborted ? 'local_model_aborted' : errorCode]);
        setPrompt(message);
        setSent('');
        setText('');
      }
    } finally {
      signal.removeEventListener('abort', abort);
      if (localTurn.current?.id === requestId) localTurn.current = undefined;
      if (active.current === controller) {
        active.current = undefined;
        setLocalGenerating(false);
        setBusy(false);
      }
    }
  }

  function upsertRun(summary: RunSummary) {
    setActiveRun(summary);
    setDecidedIds([]);
    setRollbackNotice('');
    setRecentRuns((current) => [summary, ...current.filter((item) => item.id !== summary.id)].slice(0, 30));
  }

  async function consumeStream(
    response: Response,
    onThread: (thread: Thread) => void,
  ) {
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({})) as { error?: { message?: string } };
      throw new Error(data.error?.message ?? '发送失败。');
    }
    let finished = false;
    for await (const data of sseData(response.body, new TextDecoder())) {
      const frame = chatFrameSchema.parse(JSON.parse(data));
      if (frame.type === 'thread') onThread(frame.thread);
      if (frame.type === 'run') upsertRun(frame.run);
      if (frame.type === 'text') setText((current) => current + frame.text);
      if (frame.type === 'tool_output') {
        setLiveOutput((current) => ({
          name: frame.name,
          text: ((current?.name === frame.name ? current.text : '') + frame.chunk).slice(-16_000),
        }));
      }
      if (frame.type === 'tool') {
        setLiveOutput(undefined);
        setTools((current) => [...current, frame]);
        if (frame.status === 'completed' && frame.name.startsWith('card.')) {
          triggerCardsRefresh();
        }
        if (frame.status === 'completed' && frame.name.startsWith('ui_theme.')) {
          triggerThemeRefresh();
        }
      }
      if (frame.type === 'error') throw new Error(frame.message);
      if (frame.type === 'done') {
        setLiveOutput(undefined);
        finished = true;
      }
    }
    if (!finished) throw new Error('回复中断，请查看活动日志。');
  }

  async function resumeRun(runId: string) {
    if (active.current || !online || !isOnline()) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setText((current) => current && !current.endsWith('\n') ? current + '\n' : current);
    setError('');
    try {
      const response = await request('/api/runs/' + runId + '/resume', { ...jsonPost(), signal: controller.signal });
      await consumeStream(response, () => {});
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '续跑失败。');
      }
    } finally {
      if (active.current === controller) { active.current = undefined; setBusy(false); }
      void refreshBudget();
      triggerShellStatusRefresh();
    }
  }

  async function stopRun() {
    if (localTurn.current) {
      localTurn.current.stop();
      return;
    }
    active.current?.abort();
    if (!activeRun || (activeRun.status !== 'running' && activeRun.status !== 'waiting_approval')) return;
    try {
      const response = await request('/api/actions/run.abort', jsonPost({ run_id: activeRun.id }));
      if (response.ok) {
        const refreshed = await request('/api/runs/' + activeRun.id);
        if (refreshed.ok) upsertRun(runDetailResponseSchema.parse(await refreshed.json()).data);
        triggerShellStatusRefresh();
      }
    } catch {
      setError('中断请求发送失败，请检查活动日志。');
    }
  }

  async function rollbackRunChanges(run: RunSummary) {
    const bridge = desktopWorkspace();
    if (!bridge || !run.workspace_id || !run.changed_files.length || rollingBack || busy || !online || !isOnline()) return;
    const seen = new Set<string>();
    const firstSnapshots = run.changed_files.filter((item) => {
      if (seen.has(item.path)) return false;
      seen.add(item.path);
      return true;
    });
    if (!confirmAction(`撤销本轮修改的 ${firstSnapshots.length} 个文件？每个文件恢复前均会先备份当前状态。`)) return;
    setRollingBack(true);
    setRollbackNotice('');
    setError('');
    try {
      const items = await Promise.all(firstSnapshots.map(async (entry) => {
        const current = await bridge.read(run.workspace_id!, entry.path);
        if (current.ok) return { snapshot_id: entry.snapshot_id, base_sha256: current.data.sha256 };
        if (current.error.code === 'workspace_path_unavailable') return { snapshot_id: entry.snapshot_id, base_sha256: null };
        throw new Error(current.error.message);
      }));
      const result = await bridge.restoreBatch({ workspace_id: run.workspace_id, items });
      if (!result.ok) throw new Error(result.error.message);
      setRollbackNotice(`已撤销本轮 ${result.data.restored.length} 个文件的改动。`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '批量撤销失败，请前往工作区手动核对快照。');
    } finally {
      setRollingBack(false);
    }
  }

  async function decideRunApproval(runId: string, approvalId: string, decision: 'approve' | 'reject') {
    if (!activeRun || activeRun.id !== runId || reviewing || busy || !online || !isOnline()) return;
    setReviewing(true);
    setError('');
    let shouldResume = false;
    try {
      const response = await request(`/api/approvals/${approvalId}/${decision}`, jsonPost());
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(data.error?.message ?? '审批处理失败。');
      }
      const nextDecided = [...new Set([...decidedIds, approvalId])];
      setDecidedIds(nextDecided);
      shouldResume = activeRun.pending_approvals.every((item) => nextDecided.includes(item.approval_id));
      triggerShellStatusRefresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '审批处理失败。');
    } finally {
      setReviewing(false);
    }
    if (shouldResume) await resumeRun(runId);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = prompt.trim();
    if (!message || active.current || loading || (mode === 'cloud' && (!online || !isOnline()))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setPrompt('');
    setSent(message);
    setText('');
    setTools([]);
    setLiveOutput(undefined);
    if (workspace) setActiveRun(undefined);
    setError('');
    if (mode === 'local') return sendLocal(message, controller);
    let id = threadId;
    let persisted = false;
    try {
      const response = await request('/api/chat/stream', {
        ...jsonPost({
          message,
          page,
          ...(threadId && { thread_id: threadId }),
          ...(noteId && { note_id: noteId }),
          ...(workspace && { workspace: true }),
          ...(workspace && selectedWorkspaceId && { workspace_id: selectedWorkspaceId }),
          ...(selectedModelProfileId && { model_profile_id: selectedModelProfileId }),
          ...(workspace && fileContext && {
            context: {
              ...(fileContext.path && { path: fileContext.path }),
              ...(fileContext.excerpt && { excerpt: fileContext.excerpt }),
            },
          }),
        }),
        signal: controller.signal,
      });
      await consumeStream(response, (thread) => {
        id = thread.id;
        persisted = true;
        setThreadId(id);
        setThreads((current) => current.some((item) => item.id === id) ? current : [thread, ...current]);
      });
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '发送失败。');
        if (!persisted) { setPrompt(message); setSent(''); }
      }
    } finally {
      if (persisted && !controller.signal.aborted) {
        try {
          setHistory(await readHistory(id, controller.signal));
          setSent('');
          if (!workspace) setText('');
        } catch { /* Keep the streamed reply visible when refreshing history fails. */ }
      }
      if (active.current === controller) { active.current = undefined; setBusy(false); }
      void refreshBudget();
      triggerShellStatusRefresh();
    }
  }

  const runBadgeClass: Record<RunSummary['status'], string> = {
    running: 'info',
    waiting_approval: 'warn',
    completed: 'ok',
    failed: 'bad',
    aborted: '',
    limit_reached: 'bad',
  };

  return (
    <section className="aigrid fill ai-panel">
      {/* 左侧：会话列表 & 未完成运行 */}
      <aside className="list">
        <div className="ai-thread-bar">
          <button type="button" className="btn" onClick={() => void select('')} disabled={busy && !localGenerating}>
            <Icon name="plus" small />新会话
          </button>
          <select
            aria-label="历史会话"
            value={threadId}
            disabled={busy && !localGenerating}
            onChange={(event) => void select(event.target.value)}
          >
            <option value="">新会话</option>
            {threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
          </select>
          <button
            type="button"
            className={`pill top-icon-btn mobile-only${drawerOpen ? ' on' : ''}`}
            aria-expanded={drawerOpen}
            aria-label="模型与工作区设置"
            title="模型与工作区设置"
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <Icon name="settings" small />
          </button>
        </div>
        <div className="ai-thread-list col" style={{ gap: 6 }}>
          <div className="mut" style={{ fontSize: 12, marginTop: 4 }}>历史会话</div>
          <div className="col" style={{ gap: 6 }}>
            {threads.map((thread) => (
              <button
                key={thread.id}
                type="button"
                className={`th${thread.id === threadId ? ' on' : ''}`}
                disabled={busy && !localGenerating}
                onClick={() => void select(thread.id)}
              >
                <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {thread.title}
                </span>
              </button>
            ))}
            {threads.length === 0 && <div className="mut" style={{ fontSize: 12 }}>暂无历史会话</div>}
          </div>
        </div>
        {mode === 'cloud' && !activeRun && recentRuns.some((run) => run.status === 'waiting_approval') && (
          <div className="col" style={{ marginTop: 6, paddingTop: 8, borderTop: '1px solid var(--line)', gap: 6 }} aria-label="未完成编码运行">
            <div className="mut" style={{ fontSize: 12 }}>待审批任务（未完成编码运行）</div>
            {recentRuns.filter((run) => run.status === 'waiting_approval').slice(0, 3).map((run) => (
              <button
                key={run.id}
                type="button"
                className="th"
                style={{ borderColor: 'rgba(226, 179, 65, .5)' }}
                disabled={busy}
                onClick={() => upsertRun(run)}
              >
                <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{run.title}</span>
                <small><Icon name="clock" small /> 等待审批 · {run.steps_used}/{run.limits.max_steps} 步</small>
              </button>
            ))}
          </div>
        )}
      </aside>

      {/* 右侧：主对话区与防压扁滚动流 */}
      <div className="conv">
        <div className={`aihead${drawerOpen ? '' : ' mob-collapsed'}`}>
          {local ? (
            <div className="seg" role="group" aria-label="模型">
              <button type="button" className={mode === 'cloud' ? 'on' : ''} disabled={busy || offline}
                onClick={() => chooseMode('cloud')}>☁ 云端模型</button>
              <button type="button" className={mode === 'local' ? 'on' : ''} disabled={busy}
                onClick={() => chooseMode('local')}>🖥 本地模型</button>
            </div>
          ) : (
            <span className="bd info">☁ 云端模型</span>
          )}
          <span className="sp" />
          {mode === 'cloud' && (
            <>
              {budget && (
                <span
                  className={`bd ${budget.status === 'exceeded' ? 'bad' : budget.status === 'warning' ? 'warn' : ''}`}
                  title={`今日已用 $${budget.today_cost.toFixed(4)}`}
                >
                  本月 ${budget.month_cost.toFixed(2)} / {budget.monthly_limit}
                </span>
              )}
              <select
                aria-label="选择模型来源"
                value={selectedModelProfileId}
                disabled={busy || !online}
                onChange={(e) => setSelectedModelProfileId(e.target.value)}
              >
                {modelProfiles.length === 0 && <option value="">未配置模型来源</option>}
                {modelProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} · {p.model_name}{p.thinking_level !== 'off' ? ` (${p.thinking_level})` : ''}
                  </option>
                ))}
              </select>
              <Link to="/settings" className="btn ghost sm" style={{ textDecoration: 'none' }}>
                ⚙ 模型设置
              </Link>
              <select
                aria-label="选择工作区"
                value={selectedWorkspaceId}
                disabled={busy || !online}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedWorkspaceId(nextId);
                  if (nextId) setWorkspace(true);
                }}
              >
                <option value="">工作区：自动（全部）</option>
                {workspaces.map((w) => (
                  <option key={w.workspace_id} value={w.workspace_id}>
                    {w.name}{w.online ? '（在线）' : '（离线）'}
                  </option>
                ))}
              </select>
              <label className="row" style={{ cursor: 'pointer' }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={workspace}
                  aria-label="工作区模式"
                  className={`sw${workspace ? ' on' : ''}`}
                  disabled={busy}
                  onClick={() => setWorkspace(!workspace)}
                />
                <span style={{ fontSize: 13 }}>工作区模式</span>
              </label>
            </>
          )}
        </div>

        {mode === 'cloud' && budget?.status === 'exceeded' && budget.paused_reason && (
          <div className="bar r" role="status">{budget.paused_reason}</div>
        )}
        {mode === 'cloud' && budget?.status === 'warning' && (
          <div className="bar y" role="status">
            本月模型费用已达预算的 {Math.round(budget.warning_ratio * 100)}%（${budget.month_cost.toFixed(2)} / ${budget.monthly_limit}），请注意控制高频调用。
          </div>
        )}
        {mode === 'local' && (
          <div className="bar b">
            <span>本地推理 · 记录保存到云端（仅生成回答，无法修改业务数据）</span>
            {localStatus && <span className="mut" style={{ marginLeft: 'auto' }}>{localStatus}</span>}
          </div>
        )}
        {workspace && mode === 'cloud' && (
          <div className="mut" style={{ fontSize: 12 }}>读取片段将发给模型。可写工作区的文件变更与验证需你批准，可随时停止与回滚。</div>
        )}
        {threadLink && mode === 'cloud' && (
          <div className="mut" style={{ fontSize: 12 }}>当前关联笔记：<Link to={threadLink}>{noteId}</Link></div>
        )}
        {!online && <div className="bar y">离线，仅可查看。</div>}

        <div className="ai-scroll" ref={scrollRef} aria-live="polite">
          {history.messages.map((message) => (
            <article className={`msg ${message.role === 'user' ? 'u' : 'a'} chat-message`} key={message.id}>
              <div className="who">{message.role === 'user' ? '你' : 'AI'}</div>
              <p>{message.role === 'assistant' ? renderMessageNodes(message.text) : message.text}</p>
            </article>
          ))}
          {sent && (
            <article className="msg u chat-message">
              <div className="who">你</div>
              <p>{sent}</p>
            </article>
          )}
          {text && (
            <article className="msg a chat-message">
              <div className="who">AI</div>
              <p>{renderMessageNodes(text)}</p>
            </article>
          )}
          {busy && (
            <div className="col" style={{ gap: 6 }}>
              <div className="row mut" style={{ fontSize: 12.5 }} role="status">
                <span className="spin" />
                <span>{liveOutput ? `正在执行 ${liveOutput.name}…` : '正在回复…'}</span>
              </div>
              {liveOutput?.text && <pre className="term" aria-label="实时命令输出">{liveOutput.text}</pre>}
            </div>
          )}

          {mode === 'cloud' && tools.some((t) => t.status === 'completed' && (t.name === 'card.create' || t.name === 'card.update' || t.name === 'card_template.create')) && (
            <div className="bar b row w" role="status">
              <span className="sp">✨ 卡片已创建或更新，可以前往卡片管理调整尺寸、内嵌页面或悬浮设置。</span>
              <Link to="/cards" className="btn sm" style={{ textDecoration: 'none' }}>前往卡片管理 →</Link>
            </div>
          )}

          {mode === 'cloud' && tools.length > 0 && (
            <details className="fold" open={busy || tools.some((t) => t.status !== 'completed' || Boolean(t.output))}>
              <summary>⚙ 本轮工具调用（{tools.length} 项）</summary>
              <ul className="tool-list chat-tools" style={{ marginTop: 8 }} aria-label="工具调用">
                {tools.map(({ name, status, detail, output }, index) => (
                  <li className="tool" key={index}>
                    <span>⚙ {name} · </span>
                    <span className={`bd ${status === 'completed' ? 'ok' : status === 'approval' ? 'warn' : 'bad'}`}>
                      {status === 'approval' ? <Link to="/activity">已提交审批，去活动日志批准</Link> : status === 'completed' ? '已执行' : '失败'}
                    </span>
                    {detail && <span className="mut"> · {detail}</span>}
                    {status === 'completed' && (name === 'card.create' || name === 'card.update' || name === 'card_template.create') && (
                      <Link to="/cards" style={{ marginLeft: 'auto', fontSize: 12 }}>在卡片管理查看与调整投放 →</Link>
                    )}
                    {output && (
                      <details style={{ width: '100%', marginTop: 4 }} open={status === 'failed' || name === 'workspace.verify'}>
                        <summary className="mut" style={{ fontSize: 12 }}>查看命令输出</summary>
                        <pre className="term" style={{ marginTop: 6 }}>{output}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {mode === 'cloud' && activeRun && (
            <section className={`card run ${activeRun.status} col`} style={{ gap: 8 }} aria-label="编码运行状态">
              <div className="row w">
                <strong style={{ fontSize: 15 }}>多步运行 · {activeRun.title}</strong>
                <span className={`bd ${runBadgeClass[activeRun.status]}`}>{runStatusLabels[activeRun.status]}</span>
                <span className="sp" />
                {(activeRun.status === 'running' || activeRun.status === 'waiting_approval') && (
                  <button type="button" className="btn d sm" disabled={reviewing} onClick={() => void stopRun()}>停止运行</button>
                )}
              </div>
              <div className={`pbar ${activeRun.status === 'waiting_approval' ? 'w' : ''}`}>
                <i style={{ width: `${Math.min(100, (activeRun.steps_used / activeRun.limits.max_steps) * 100)}%` }} />
              </div>
              <div className="stats">
                <div><span>已用步数</span><b>{activeRun.steps_used} / {activeRun.limits.max_steps}</b></div>
                <div><span>工具调用</span><b>{activeRun.tool_calls_used} / {activeRun.limits.max_tool_calls}</b></div>
                <div><span>当前花费</span><b>${activeRun.cost_used.toFixed(4)} / ${activeRun.limits.max_cost}</b></div>
              </div>
              {activeRun.last_error && <p className="bar r" role="status">{activeRun.last_error}</p>}
              {activeRun.status === 'waiting_approval' && activeRun.pending_approvals.length > 0 && (
                <div className="col" aria-label="运行待审批操作">
                  {activeRun.pending_approvals.map((item) => {
                    const handled = decidedIds.includes(item.approval_id);
                    return (
                      <article className="apvcard" key={item.approval_id}>
                        <strong>⏸ 待批准动作：{item.action}</strong>
                        <ApprovalPreview action={item.action} params={item.params} />
                        {handled ? <p className="mut" role="status">已处理此项</p> : (
                          <div className="row">
                            <button type="button" className="btn ok sm" disabled={!online || busy || reviewing}
                              onClick={() => void decideRunApproval(activeRun.id, item.approval_id, 'approve')}>批准并继续</button>
                            <button type="button" className="btn d sm" disabled={!online || busy || reviewing}
                              onClick={() => void decideRunApproval(activeRun.id, item.approval_id, 'reject')}>拒绝</button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                  <div>
                    <button type="button" className="btn sm ghost" disabled={!online || busy || reviewing}
                      onClick={() => void resumeRun(activeRun.id)}>继续运行</button>
                  </div>
                </div>
              )}
              {activeRun.changed_files.length > 0 && (
                <div className="col" style={{ gap: 6 }}>
                  <div className="row w">
                    <span className="mut" style={{ fontSize: 12 }}>
                      已写盘：{[...new Set(activeRun.changed_files.map((item) => item.path))].join('、')}
                    </span>
                    <span className="sp" />
                    {hasDesktopWorkspace && activeRun.workspace_id && (
                      <div className="row">
                        <button type="button" className="btn d sm" disabled={!online || busy || rollingBack}
                          onClick={() => void rollbackRunChanges(activeRun)}>
                          {rollingBack ? '正在撤销…' : '一键撤销本轮改动'}
                        </button>
                        <Link to={`/workspaces?run=${activeRun.id}`} style={{ fontSize: 12.5 }}>
                          去工作区查看快照 →
                        </Link>
                      </div>
                    )}
                  </div>
                  {rollbackNotice && <div className="bar b" role="status">{rollbackNotice}</div>}
                </div>
              )}
            </section>
          )}

          {history.runs.length > 0 && (
            <details className="fold">
              <summary>🕘 历史运行与工具回放（{history.runs.length} 轮）</summary>
              <div className="col" style={{ marginTop: 8, gap: 8 }}>
                {history.runs.map((run) => (
                  <div className="card col" style={{ padding: 10, background: 'var(--panel)', gap: 6 }} key={run.run_id}>
                    <div className="row w">
                      <strong>{run.title}</strong>
                      <span className={`bd ${runBadgeClass[run.status]}`}>{runStatusLabels[run.status]}</span>
                      <span className="sp" />
                      <span className="mut mono" style={{ fontSize: 12 }}>{run.steps_used} 步 · {run.tool_calls_used} 次工具 · ${run.cost_used.toFixed(4)}</span>
                    </div>
                    {run.tools.length > 0 && (
                      <ul className="tool-list">
                        {run.tools.map((t, idx) => (
                          <li className="tool" key={idx}>
                            <code>{t.name}</code>
                            <span className={`bd ${t.status === 'completed' ? 'ok' : t.status === 'approval' ? 'warn' : 'bad'}`}>
                              {t.status === 'completed' ? '已执行' : t.status === 'approval' ? '待审批' : '失败'}
                            </span>
                            {t.detail && <span className="mut">{t.detail}</span>}
                            {t.diff && (
                              <details style={{ width: '100%' }}>
                                <summary className="mut" style={{ fontSize: 12 }}>查看改动 Diff（{t.diff.path}）</summary>
                                <div className="diff" style={{ marginTop: 4 }}>
                                  {buildLineDiff(t.diff.old_text, t.diff.new_text).map((row, rIdx) => (
                                    <div className={row.kind} key={rIdx}>
                                      {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '}{row.text}
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}

          {history.usage.length > 0 && (
            <details className="fold">
              <summary>📊 模型用量明细（{history.usage.length} 次调用）</summary>
              <ul className="col" style={{ marginTop: 8, gap: 6 }}>
                {history.usage.map((usage, index) => (
                  <li className="card" style={{ padding: 10 }} key={index}>
                    <strong>{usage.model}</strong>
                    <div className="mut mono" style={{ fontSize: 12 }}>
                      输入 {usage.input_tokens ?? '未知'} · 输出 {usage.output_tokens ?? '未知'} token · {usage.duration_ms} ms
                      {' · 费用 ' + (usage.cost === null ? '未知' : '$' + String(usage.cost))}
                    </div>
                    {usage.failure && <div className="mut" style={{ fontSize: 12 }}>调用结果 {usage.failure}</div>}
                    {usage.tools.length > 0 && <div className="mut" style={{ fontSize: 12 }}>工具 {usage.tools.join('、')}</div>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>

        {error && <p role="alert" className="bar r">{error}</p>}

        {fileContext && mode === 'cloud' && (
          <div className="ctx">
            <span className="sp" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              📎 已关联文件 <code>{fileContext.path ?? '选区片段'}</code>
              {fileContext.excerpt ? `（${fileContext.excerpt.length} 字符）` : ''}
            </span>
            <button type="button" className="btn sm ghost" onClick={() => setFileContext(undefined)}>清除</button>
          </div>
        )}

        <form className="compose" onSubmit={(event) => void send(event)}>
          <textarea
            id="ai-prompt"
            aria-label="消息"
            placeholder={mode === 'local' ? '输入要问本地模型的问题' : '把这条笔记整理成三条待办'}
            rows={2}
            maxLength={4000}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && prompt.trim()) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            disabled={busy}
            required
          />
          {(busy || localGenerating) && (
            <button type="button" className="btn d sm" onClick={() => void stopRun()}>停止</button>
          )}
          <button type="submit" className="btn" disabled={(mode === 'cloud' && !online) || busy || loading || !prompt.trim()}>
            发送
          </button>
        </form>
      </div>
    </section>
  );
}
