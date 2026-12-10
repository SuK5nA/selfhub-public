import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { useLocation, useMatch, useNavigate, useParams } from 'react-router';
import type { NoteCache, NoteDetail, NoteList } from './note-cache';
import { useNoteConnection } from './note-connection';
import { isOnline } from './platform';
import {
  encodeUlid, eventFeedResponseSchema, maxNoteQueryLength, noteDetailResponseSchema, noteIdSchema, noteListResponseSchema,
  noteDeleteApprovalResponseSchema, noteDeleteRequestResponseSchema, noteUpdateConflictResponseSchema,
  noteWriteResponseSchema, type NoteBlock,
} from '@selfhub/shared';

type NoteRequest = (url: string, options?: RequestInit) => Promise<Response>;
type Search = { q: string; cursors: string[] };
type Editor = { original?: NoteDetail };
type DeletedNote = { id: string; title: string; seq: string };
export type NoteSyncState = { cursor: string; lastSuccessAt?: string; lastError?: string };

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function noteListQuery(search: Search) {
  const params = new URLSearchParams();
  const cursor = search.cursors.at(-1);
  if (search.q) params.set('q', search.q);
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

async function fetchNoteList(request: NoteRequest, query: string, signal: AbortSignal) {
  const response = await request('/api/notes?' + query, { signal });
  if (!response.ok) throw new Error();
  return noteListResponseSchema.parse(await response.json()).data;
}

async function fetchNoteDetail(request: NoteRequest, id: string, signal: AbortSignal) {
  const response = await request('/api/notes/' + id, { signal });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error();
  return noteDetailResponseSchema.parse(await response.json()).data;
}

function newTextBlock(): NoteBlock {
  return { block_id: encodeUlid(Date.now(), crypto.getRandomValues(new Uint8Array(10))), type: 'text', text: '' };
}

function NoteEditor({ original, online, connectionStatus, request, onCancel, onSaved }: Editor & {
  online: boolean;
  connectionStatus: string;
  request: NoteRequest;
  onCancel: () => void;
  onSaved: (id: string, conflictCopy?: boolean) => void;
}) {
  const [title, setTitle] = useState(original?.title ?? '');
  const [blocks, setBlocks] = useState(() => original?.blocks ?? [newTextBlock()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !isOnline()) return;
    const titleChanged = title !== original?.title;
    if (titleChanged && !title.trim()) {
      setError('请输入笔记标题。');
      return;
    }
    const originalBlocks = original?.blocks ?? [];
    const blocksChanged = blocks.length !== originalBlocks.length || blocks.some((block, i) => (
      block.block_id !== originalBlocks[i]?.block_id || block.text !== originalBlocks[i]?.text
    ));
    if (original && !titleChanged && !blocksChanged) {
      onCancel();
      return;
    }
    // Send the displayed draft so a conflict copy preserves its title and body together.
    const payload = original ? { id: original.id, base_version: original.version, title, blocks }
      : { title, blocks: blocks.filter(({ text }) => text.length > 0) };

    setSaving(true);
    setError('');
    try {
      const response = await request(original ? '/api/actions/note.update' : '/api/actions/note.create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      if (response.status === 409) {
        const conflict = noteUpdateConflictResponseSchema.safeParse(await response.json());
        if (conflict.success) {
          onSaved(conflict.data.error.conflict_copy.id, true);
        } else {
          setError('笔记暂时无法保存，你输入的内容仍在编辑框里。');
        }
      } else if (!response.ok) {
        setError('笔记保存失败。请稍后重试。');
      } else {
        const result = noteWriteResponseSchema.parse(await response.json());
        onSaved(result.data.id);
      }
    } catch {
      setError('暂时无法确认保存结果。请先检查笔记列表，再决定是否重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="col">
      <h1 style={{ margin: 0, fontSize: 20 }}>{original ? '编辑笔记' : '新建笔记'}</h1>
      <form className="note-editor col" style={{ border: 0, padding: 0, margin: 0, maxWidth: 'none' }} onSubmit={(event) => void save(event)} aria-busy={saving}>
        <div>
          <label className="mut" htmlFor="note-title">标题</label>
          <input id="note-title" value={title} onChange={(event) => setTitle(event.target.value)} required disabled={saving} />
        </div>
        <div className="note-blocks">
          {blocks.map((block, index) => (
            <div className="note-block" key={block.block_id}>
              <div className="note-controls">
                <label className="mut" htmlFor={block.block_id}>正文{blocks.length > 1 ? ` ${index + 1}` : ''}</label>
                <button type="button" className="sm" aria-label={`移除第 ${index + 1} 段`} disabled={saving}
                  onClick={() => setBlocks((current) => current.filter(({ block_id }) => block_id !== block.block_id))}>移除段落</button>
              </div>
              <textarea id={block.block_id} rows={4} value={block.text} disabled={saving} onChange={(event) => {
                const text = event.target.value;
                setBlocks((current) => current.map((entry) => entry.block_id === block.block_id ? { ...entry, text } : entry));
              }} />
            </div>
          ))}
        </div>
        <button className="note-add-paragraph sm" type="button" disabled={saving}
          onClick={() => {
            const block = newTextBlock();
            setBlocks((current) => [...current, block]);
          }}>＋ 添加段落</button>
        <p className="muted" role="status">{online ? connectionStatus : '当前离线，联网后才能保存。'}</p>
        {error && <p className="bar r" role="alert">{error}</p>}
        <div className="note-controls">
          <button type="submit" className="p" disabled={saving || !online}>{saving ? '正在保存…' : '保存笔记'}</button>
          <button type="button" disabled={saving} onClick={onCancel}>取消</button>
        </div>
      </form>
    </div>
  );
}

export function NotePage({ request, sync, setSync, token, renewAccess, cache }: {
  request: NoteRequest;
  sync: NoteSyncState;
  setSync: Dispatch<SetStateAction<NoteSyncState>>;
  token?: string;
  renewAccess: (token: string) => Promise<string>;
  cache: NoteCache;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { id: selectedId } = useParams<'id'>();
  const creating = Boolean(useMatch('/notes/new'));
  const editing = Boolean(useMatch('/notes/:id/edit'));
  const [search, setSearch] = useState<Search>({ q: '', cursors: [] });
  const query = noteListQuery(search);
  const [list, setList] = useState<NoteList>();
  const [listError, setListError] = useState(false);
  const [loadedDetail, setDetail] = useState<NoteDetail>();
  const detail = loadedDetail?.id === selectedId ? loadedDetail : undefined;
  const [detailFailure, setDetailFailure] = useState<{ id: string; message: string }>();
  const detailError = detailFailure?.id === selectedId ? detailFailure?.message : undefined;
  const [detailRevision, reloadDetail] = useState(0);
  const [conflictCopyId, setConflictCopyId] = useState<string>();
  const [approval, setDeleteApproval] = useState<{ approvalId: string; note: NoteDetail; route: string }>();
  const deleteApproval = approval?.route === location.key ? approval : undefined;
  const [deletedNotes, setDeletedNotes] = useState<DeletedNote[]>([]);
  const [deletionBusy, setDeletionBusy] = useState(false);
  const [deletionError, setDeletionError] = useState('');
  const [syncStatus, setSyncStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const listRequest = useRef<AbortController>();
  const detailRequest = useRef<AbortController>();
  const syncRequest = useRef<AbortController>();
  const [notification, setNotification] = useState(0);
  const requestSync = useCallback(() => setNotification((current) => current + 1), []);
  const { online, status: connectionStatus } = useNoteConnection(token, renewAccess, requestSync);
  const handledNotification = useRef(0);
  const syncing = syncStatus === 'loading';

  const activeRoute = useRef<string>();
  useLayoutEffect(() => {
    activeRoute.current = location.key;
    setSyncStatus('idle');
    setDeleteApproval(undefined);
    setDeletionError('');
    return () => {
      activeRoute.current = undefined;
      syncRequest.current?.abort();
      syncRequest.current = undefined;
    };
  }, [location.key]);

  useEffect(() => {
    const query = noteListQuery(search);
    if (!online) {
      const snapshot = cache.readList(query);
      setList(snapshot);
      setListError(!snapshot);
      return;
    }
    const controller = new AbortController();
    listRequest.current = controller;
    const { signal } = controller;
    fetchNoteList(request, query, signal)
      .then((data) => {
        if (signal.aborted) return;
        cache.saveList(query, data);
        setList(data);
        setListError(false);
      })
      .catch(() => { if (!signal.aborted) setListError(true); });
    return () => controller.abort();
  }, [cache, online, request, search]);

  useEffect(() => {
    if (!selectedId) return;
    if (!noteIdSchema.safeParse({ id: selectedId }).success) {
      setDetailFailure({ id: selectedId, message: '找不到这条笔记。' });
      return;
    }
    if (!online) {
      const snapshot = cache.readDetail(selectedId);
      setDetail(snapshot);
      setDetailFailure(snapshot ? undefined : { id: selectedId, message: '这条笔记尚未缓存，联网后可查看。' });
      return;
    }
    const controller = new AbortController();
    detailRequest.current = controller;
    const { signal } = controller;
    fetchNoteDetail(request, selectedId, signal)
      .then((data) => {
        if (signal.aborted) return;
        if (data) cache.saveDetail(data);
        else cache.removeNotes(new Set([selectedId]));
        setDetail(data);
        setDetailFailure(data ? undefined : { id: selectedId, message: '找不到这条笔记。' });
      })
      .catch(() => {
        if (!signal.aborted) setDetailFailure({ id: selectedId, message: '笔记加载失败，请返回列表重试。' });
      });
    return () => controller.abort();
  }, [cache, online, request, selectedId, detailRevision]);

  function loadPage(next: Search) {
    setList(undefined);
    setListError(false);
    setSearch(next);
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (syncRequest.current) return;
    const fields = new FormData(event.currentTarget);
    loadPage({ q: String(fields.get('q') ?? '').trim(), cursors: [] });
  }

  const syncNotes = useCallback(async (pendingNotification: number) => {
    if (syncRequest.current || !isOnline()) return;
    const controller = new AbortController();
    const { signal } = controller;
    syncRequest.current = controller;
    setSyncStatus('loading');
    let failure = '无法获取事件，请重试。';
    try {
      let after = sync.cursor;
      let hasMore: boolean;
      let notesChanged = false;
      let selectedChanged = false;
      const possiblyDeleted = new Set<string>();
      do {
        failure = '无法获取事件，请重试。';
        const response = await request('/api/events?after=' + after, { signal });
        if (!response.ok) {
          failure = response.status === 503 ? '事件暂时不可用（HTTP 503），请重试。'
            : '事件拉取失败（HTTP ' + response.status + '）。';
          throw new Error();
        }
        failure = '收到的事件数据格式异常。';
        const { data } = eventFeedResponseSchema.parse(await response.json());
        if (data.has_more && BigInt(data.next_after) <= BigInt(after)) throw new Error();
        for (const event of data.events) {
          if (event.subject_type !== 'item' || !event.kind.startsWith('note.')) continue;
          notesChanged = true;
          if (event.subject_id === selectedId) selectedChanged = true;
          // Undoing a creation can delete the note as well.
          if (event.kind === 'note.deleted' || event.kind === 'note.undone') possiblyDeleted.add(event.subject_id);
        }
        after = data.next_after;
        hasMore = data.has_more;
      } while (hasMore);

      if (signal.aborted) return;
      cache.removeNotes(possiblyDeleted);
      failure = '事件已拉取，但笔记刷新失败，请重试。';
      const refreshDetail = selectedId && noteIdSchema.safeParse({ id: selectedId }).success && (selectedChanged || !detail);
      const [nextList, nextDetail] = await Promise.all([
        notesChanged || !list ? fetchNoteList(request, query, signal) : undefined,
        refreshDetail ? fetchNoteDetail(request, selectedId, signal) : undefined,
      ]);
      if (signal.aborted) return;
      if (nextList) {
        listRequest.current?.abort();
        cache.saveList(query, nextList);
        setList(nextList);
        setListError(false);
      }
      if (refreshDetail) {
        detailRequest.current?.abort();
        if (nextDetail) cache.saveDetail(nextDetail);
        else cache.removeNotes(new Set([selectedId]));
        setDetail(nextDetail);
        setDetailFailure(nextDetail ? undefined : { id: selectedId, message: '找不到这条笔记。' });
      }
      setSync((previous) => ({ ...previous, cursor: after, lastSuccessAt: new Date().toISOString(), lastError: undefined }));
      setSyncStatus('done');
    } catch {
      if (!signal.aborted) {
        setSync((previous) => ({ ...previous, lastError: failure }));
        setSyncStatus('error');
      }
    } finally {
      if (!signal.aborted) {
        handledNotification.current = pendingNotification;
        syncRequest.current = undefined;
      }
      controller.abort();
    }
  }, [cache, detail, list, request, query, selectedId, setSync, sync.cursor]);

  useEffect(() => {
    // Keep the editor's original version and the note being approved stable until the user leaves that state.
    if (!online || creating || editing || deletionBusy || deleteApproval || syncing) return;
    if (notification > handledNotification.current) void syncNotes(notification);
  }, [online, creating, editing, deletionBusy, deleteApproval, syncing, notification, syncNotes]);

  function openNote(id: string, replace = false) {
    setDetail(undefined);
    setDetailFailure(undefined);
    setConflictCopyId(undefined);
    setDeletionError('');
    reloadDetail((revision) => revision + 1);
    navigate('/notes/' + id, { replace });
  }

  async function requestDeletion(note: NoteDetail) {
    if (deletionBusy || !isOnline()) return;
    setDeletionBusy(true);
    setDeletionError('');
    try {
      const response = await request('/api/actions/note.delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: note.id, base_version: note.version }),
      });
      if (response.status !== 202) throw new Error();
      const { data } = noteDeleteRequestResponseSchema.parse(await response.json());
      if (activeRoute.current === location.key) setDeleteApproval({ approvalId: data.approvalId, note, route: location.key });
    } catch {
      setDeletionError('暂时无法提交删除申请，请重试。');
    } finally {
      setDeletionBusy(false);
    }
  }

  async function decideDeletion(decision: 'approve' | 'reject') {
    if (!deleteApproval || deletionBusy || !isOnline()) return;
    const { approvalId, note } = deleteApproval;
    setDeletionBusy(true);
    setDeletionError('');
    try {
      const response = await request('/api/approvals/' + approvalId + '/' + decision, { method: 'POST' });
      if (response.status >= 400 && response.status < 500) {
        setDeleteApproval(undefined);
        loadPage({ q: search.q, cursors: [] });
        if (activeRoute.current === location.key) {
          reloadDetail((revision) => revision + 1);
          setDeletionError('此删除申请已无法处理。已重新加载笔记。');
        }
        return;
      }
      if (!response.ok) throw new Error();
      if (decision === 'approve') {
        const { result } = noteDeleteApprovalResponseSchema.parse(await response.json()).data;
        cache.removeNotes(new Set([result.id]));
        setDeletedNotes((current) => [...current, { id: result.id, title: note.title, seq: result.seq }]);
        setDetail((current) => current?.id === result.id ? undefined : current);
        if (activeRoute.current === location.key) navigate('/notes', { replace: true });
        loadPage({ q: search.q, cursors: [] });
      }
      setDeleteApproval(undefined);
    } catch {
      setDeletionError('暂时无法确认处理结果，请稍后重试。');
    } finally {
      setDeletionBusy(false);
    }
  }

  async function undoDeletion(note: DeletedNote) {
    if (deletionBusy || !isOnline()) return;
    setDeletionBusy(true);
    setDeletionError('');
    try {
      const response = await request('/api/events/' + note.seq + '/undo', { method: 'POST' });
      if (!response.ok) {
        setDeletionError(response.status === 409 ? '该次删除已无法撤销。' : '撤销失败，请重试。');
        return;
      }
      setDeletedNotes((current) => current.filter(({ seq }) => seq !== note.seq));
      loadPage({ q: search.q, cursors: [] });
      if (activeRoute.current === location.key) openNote(note.id);
    } catch {
      setDeletionError('暂时无法确认撤销结果，请稍后查看笔记列表。');
    } finally {
      setDeletionBusy(false);
    }
  }

  const isEditingView = creating || (editing && Boolean(detail));
  const hasSelection = Boolean(selectedId) || isEditingView;
  const syncButton = (
    <button type="button" className="sm" disabled={!online || syncing || deletionBusy || Boolean(deleteApproval)}
      onClick={() => void syncNotes(notification)}>{syncing ? '正在同步…' : '同步笔记'}</button>
  );
  const syncNotice = syncStatus === 'done' ? <p className="muted" role="status">笔记已同步。</p>
    : syncStatus === 'error' ? <p className="error" role="alert">同步失败，请重试。</p> : null;
  const connectionNotice = <p className="muted" role="status">{connectionStatus}</p>;
  const nextCursor = list?.next_cursor;
  const awaitingDecision = Boolean(deleteApproval);

  return (
    <section className="notes split">
      {/* 左侧：搜索与笔记列表 */}
      <div className={`card col split-list${hasSelection ? ' has-sel' : ''}`} style={{ gap: 10 }}>
        <div className="row">
          <h1 style={{ margin: 0, fontSize: 18 }} className="sp">笔记</h1>
          {!hasSelection && syncButton}
          <button type="button" className="p sm" disabled={!online || syncing || deletionBusy}
            onClick={() => navigate('/notes/new')}>新建笔记</button>
        </div>
        <form className="row" role="search" onSubmit={submitSearch}>
          <input id="note-query" name="q" type="search" aria-label="搜索标题和正文" placeholder="搜索笔记…"
            defaultValue={search.q} maxLength={maxNoteQueryLength} />
          <button type="submit" className="sm" disabled={syncing}>搜索</button>
        </form>
        {!hasSelection && connectionNotice}
        {!hasSelection && syncNotice}
        {listError && <p className="bar r" role="alert">{online
          ? '笔记列表加载失败，请再次搜索。' : '这份笔记列表尚未缓存，联网后可查看。'}</p>}
        {!list && !listError && <p className="mut" role="status">正在加载笔记…</p>}
        {list?.notes.length === 0 && <p className="mut" role="status">{search.q ? '没有找到匹配的笔记。' : '暂无笔记。'}</p>}
        {!!list?.notes.length && (
          <ul aria-label={search.q ? '搜索结果' : '笔记列表'} className="col" style={{ gap: 4, margin: 0, padding: 0, listStyle: 'none' }}>
            {list.notes.map((note) => (
              <li key={note.id} style={{ background: 'transparent', border: 0, padding: 0, margin: 0 }}>
                <button type="button" className={`item note-result${note.id === selectedId ? ' on' : ''}`}
                  style={{ padding: '10px 12px', borderRadius: 14 }}
                  disabled={syncing || deletionBusy} onClick={() => openNote(note.id)}>
                  <strong>{note.title}</strong>
                  {note.snippet && <span className="mut note-text" style={{ display: 'block', marginTop: 2 }}>{note.snippet}</span>}
                  <div className="row w" style={{ marginTop: 4 }}>
                    <span className="mut">
                      <time dateTime={note.updated_at}>{dateFormat.format(new Date(note.updated_at))}</time>
                    </span>
                    {note.archived_at && <span className="tag y">已归档</span>}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
        {(search.cursors.length > 0 || nextCursor) && (
          <nav className="note-pagination row" aria-label="笔记分页">
            <button type="button" className="sm" disabled={syncing || !search.cursors.length}
              onClick={() => loadPage({ ...search, cursors: search.cursors.slice(0, -1) })}>上一页</button>
            <button type="button" className="sm" disabled={syncing || !nextCursor} onClick={() => {
              if (nextCursor) loadPage({ ...search, cursors: [...search.cursors, nextCursor] });
            }}>下一页</button>
          </nav>
        )}
      </div>

      {/* 右侧：编辑器 / 详情 / 空状态 */}
      <div className="card col">
        {deletedNotes.map((note) => (
          <div className="bar b" key={note.seq}>
            <span className="sp" role="status">已删除「{note.title}」。</span>
            <button type="button" className="sm" disabled={!online || syncing || deletionBusy}
              onClick={() => void undoDeletion(note)}>撤销删除</button>
          </div>
        ))}
        {deletionError && <p className="bar r" role="alert">{deletionError}</p>}

        {isEditingView ? (
          <NoteEditor key={location.key} original={editing ? detail : undefined} online={online}
            connectionStatus={connectionStatus} request={request}
            onCancel={() => navigate(editing ? '/notes/' + selectedId : '/notes', { replace: true })} onSaved={(id, conflictCopy) => {
              loadPage({ q: editing ? search.q : '', cursors: [] });
              if (activeRoute.current !== location.key) return;
              openNote(id, true);
              if (conflictCopy) setConflictCopyId(id);
            }} />
        ) : selectedId ? (
          <>
            <div className="row w">
              <button type="button" className="sm" disabled={syncing || deletionBusy || awaitingDecision} onClick={() => {
                setDeletionError('');
                navigate('/notes');
              }}>返回笔记列表</button>
              <span className="sp" />
              {detail && <>
                <button type="button" className="sm" disabled={!online || syncing || deletionBusy || awaitingDecision}
                  onClick={() => navigate('/notes/' + detail.id + '/edit')}>编辑笔记</button>
                {!awaitingDecision && <button type="button" className="d sm" disabled={!online || syncing || deletionBusy}
                  onClick={() => void requestDeletion(detail)}>删除笔记</button>}
              </>}
              {syncButton}
            </div>
            {syncNotice}
            {connectionNotice}
            {conflictCopyId === selectedId && (
              <p className="bar y" role="status">原笔记已有较新版本。你这次的修改已保存为冲突副本。</p>
            )}
            {deleteApproval && (
              <section className="apv col" aria-label="删除确认" aria-busy={deletionBusy}>
                <p style={{ margin: 0 }}>删除「{deleteApproval.note.title}」？确认后它会从笔记列表和搜索结果中移除。</p>
                <div className="row">
                  <button type="button" className="d" disabled={!online || deletionBusy}
                    onClick={() => void decideDeletion('approve')}>确认删除</button>
                  <button type="button" disabled={!online || deletionBusy}
                    onClick={() => void decideDeletion('reject')}>取消删除</button>
                </div>
              </section>
            )}
            {detailError && <p className="bar r" role="alert">{detailError}</p>}
            {!detail && !detailError && <p className="mut" role="status">正在加载笔记…</p>}
            {detail && (
              <article className="note-detail" style={{ border: 0, padding: 0, marginTop: 4 }}>
                <h1 style={{ margin: '0 0 6px', fontSize: 22 }}>{detail.title}</h1>
                <div className="row w mut" style={{ marginBottom: 14 }}>
                  <span>更新于 <time dateTime={detail.updated_at}>{dateFormat.format(new Date(detail.updated_at))}</time></span>
                  {detail.archived_at && <span className="tag y">已归档</span>}
                </div>
                {detail.blocks.length === 0 && <p className="mut">这条笔记没有正文。</p>}
                {detail.blocks.map((block) => <p className="note-text" style={{ margin: '6px 0' }} key={block.block_id}>{block.text}</p>)}
              </article>
            )}
          </>
        ) : (
          <div className="col" style={{ padding: '40px 12px', alignItems: 'center', textAlign: 'center' }}>
            <div style={{ fontSize: 32 }}>📝</div>
            <div className="mut">选择左侧笔记查看，或点击「新建笔记」开始书写</div>
          </div>
        )}
      </div>
    </section>
  );
}
