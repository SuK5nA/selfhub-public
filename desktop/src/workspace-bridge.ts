import { dialog, ipcMain, type BrowserWindow } from 'electron';
import { basename } from 'node:path';
import type {
  Workspace, WorkspaceBatchRestored, WorkspaceBridge, WorkspaceCommand, WorkspaceEntry, WorkspaceExec, WorkspaceExecResult,
  WorkspaceFile, WorkspaceMatch, WorkspacePatch, WorkspaceReply, WorkspaceRestore, WorkspaceRestoreBatch, WorkspaceRestored,
  WorkspaceSnapshot, WorkspaceVerify, WorkspaceVerifyResult, WorkspaceWrite, WorkspaceWritten,
} from '../../shared/dist/workspaces.js';
import type { startLocalService } from './local-service.js';
import type { createRuntimeConnection } from './runtime-connection.js';
import { canonicalWorkspaceRoot, workspaceFailure, WorkspaceError } from './workspace-files.js';

type Runtime = ReturnType<typeof createRuntimeConnection>;
type Session = NonNullable<ReturnType<Runtime['workspaceSession']>>;
type LocalService = Awaited<ReturnType<typeof startLocalService>>;

export function createWorkspaceCatalog(runtime: Runtime) {
  let owner: Session | undefined;
  let loaded = false;
  let rows = new Map<string, Workspace>();
  function current() {
    const session = runtime.workspaceSession();
    if (session !== owner) {
      owner = session;
      loaded = false;
      rows.clear();
    }
    return session;
  }
  return {
    current,
    find(id: string) {
      const session = current();
      const workspace = rows.get(id);
      if (session && workspace) return { workspace, signal: session.signal };
    },
    count() { current(); return rows.size; },
    cached(session: Session) {
      return current() === session && loaded ? [...rows.values()] : undefined;
    },
    replace(session: Session, workspaces: Workspace[]) {
      if (current() !== session) throw new WorkspaceError(401, 'workspace_session_changed', '桌面会话已变更');
      rows = new Map(workspaces.filter((row) => row.runtimeId === session.runtimeId && (row.tier === 'read' || row.tier === 'write'))
        .map((row) => [row.id, row]));
      loaded = true;
      return [...rows.values()];
    },
    set(session: Session, row: Workspace) {
      if (current() === session && row.runtimeId === session.runtimeId) rows.set(row.id, row);
    },
    remove(session: Session, id: string) {
      if (current() === session) rows.delete(id);
    },
  };
}

export function workspaceCommandHandler(catalog: ReturnType<typeof createWorkspaceCatalog>, local: LocalService | undefined) {
  return async (
    command: WorkspaceCommand,
    runtimeId: string,
    signal: AbortSignal,
    onOutput?: (chunk: string) => void,
  ): Promise<WorkspaceReply<unknown>> => {
    const session = catalog.current();
    if (!local || session?.runtimeId !== runtimeId) {
      return { ok: false, error: { code: 'workspace_not_found', message: '当前运行时找不到该工作区' } };
    }
    const response = await session.request('/api/workspaces');
    signal.throwIfAborted();
    const result = await response.json() as WorkspaceReply<{ workspaces: Workspace[] }>;
    if (!response.ok || !result.ok) return { ok: false, error: { code: 'workspace_not_found', message: '无法校验工作区登记' } };
    catalog.replace(session, result.data.workspaces);
    const { workspace_id: id } = command.params;
    if (!catalog.find(id)) {
      return { ok: false, error: { code: 'workspace_not_found', message: '当前运行时找不到该工作区' } };
    }
    const invoke = () => {
      switch (command.method) {
        case 'list': return local.call<WorkspaceEntry[]>('/workspace/list', { id, path: command.params.path, depth: command.params.depth }, signal);
        case 'search': return local.call<WorkspaceMatch[]>('/workspace/search', { id, path: command.params.path, keyword: command.params.keyword }, signal);
        case 'outline': return local.call<unknown>('/workspace/outline', { id, path: command.params.path }, signal);
        case 'read': return local.call<unknown>('/workspace/read', {
          id, path: command.params.path, preview: true,
          ...(command.params.start_line !== undefined && { start_line: command.params.start_line }),
          ...(command.params.end_line !== undefined && { end_line: command.params.end_line }),
        }, signal);
        case 'exec': return onOutput
          ? local.callStream<WorkspaceExecResult>('/workspace/exec', {
              id, command: command.params.command, argv: command.params.argv,
            }, onOutput, signal)
          : local.call<WorkspaceExecResult>('/workspace/exec', {
              id, command: command.params.command, argv: command.params.argv,
            }, signal);
        case 'verify': return onOutput
          ? local.callStream<WorkspaceVerifyResult>('/workspace/verify', {
              id, command: command.params.command, argv: command.params.argv,
            }, onOutput, signal)
          : local.call<WorkspaceVerifyResult>('/workspace/verify', {
              id, command: command.params.command, argv: command.params.argv,
            }, signal);
        case 'write': return local.call<WorkspaceWritten>('/workspace/write', {
          id, path: command.params.path, text: command.params.text, base: command.params.base_sha256,
        }, signal);
        case 'patch': return local.call<WorkspaceWritten>('/workspace/patch', {
          id, path: command.params.path, edits: command.params.edits, base: command.params.base_sha256,
        }, signal);
        case 'restore': return local.call<WorkspaceRestored>('/workspace/restore', {
          id, snapshot: command.params.snapshot_id, base: command.params.base_sha256,
        }, signal);
        case 'restore_batch': return local.call<WorkspaceBatchRestored>('/workspace/restore-batch', {
          id, items: command.params.items,
        }, signal);
      }
    };
    const output = await invoke();
    // exec / verify return objects, not lists, so only list/search payloads are capped here.
    if (!output.ok || command.method === 'exec' || command.method === 'verify' || !Array.isArray(output.data)) return output;
    // Cap directory and search payloads before putting them on the socket.
    let bytes = 0;
    const data = output.data.slice(0, 200).filter((entry: WorkspaceEntry) => {
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      return entry.path.length <= 1024 && bytes <= 128 * 1024;
    });
    return { ok: true, data };
  };
}

export function installWorkspaceBridge(
  window: BrowserWindow, origin: string, catalog: ReturnType<typeof createWorkspaceCatalog>, local: LocalService | undefined,
) {
  function failure(code: string, message: string): WorkspaceReply<never> {
    return { ok: false, error: { code, message } };
  }
  function session() {
    const current = catalog.current();
    if (!current) throw new WorkspaceError(409, 'workspace_runtime_unavailable', '请等待桌面运行时连接后重试');
    return current;
  }

  let previous: Promise<unknown> = Promise.resolve();
  function serialize<T>(operation: () => Promise<T>) {
    const result = previous.then(operation);
    previous = result.catch(() => {});
    return result;
  }

  async function action<T>(name: 'tier' | 'write' | 'patch' | 'restore' | 'restore_batch' | 'exec' | 'verify', input: object) {
    const response = await session().request(`/api/actions/workspace.${name}`, input);
    return await response.json() as WorkspaceReply<T>;
  }

  const handlers: WorkspaceBridge = {
    workspaces: () => serialize(async () => {
      const current = session();
      try {
        const response = await current.request('/api/workspaces');
        if (response.status === 401 || response.status === 403) {
          catalog.replace(current, []);
          return failure('workspace_unauthorized', '桌面会话需要重新登录');
        }
        const result = await response.json() as WorkspaceReply<{ workspaces: Workspace[] }>;
        if (result.ok && response.ok) return { ok: true, data: { workspaces: catalog.replace(current, result.data.workspaces), cached: false } };
      } catch { /* An existing session can still use registrations it has fetched. */ }
      const cached = catalog.cached(current);
      return cached ? { ok: true, data: { workspaces: cached, cached: true } }
        : failure('workspace_registry_unavailable', '暂时无法加载工作区登记');
    }),
    register: (name, excludes) => serialize(async () => {
      if (typeof name !== 'string' || name.length > 100 || !Array.isArray(excludes) || excludes.length > 32
        || excludes.some((entry) => typeof entry !== 'string' || !entry || entry.length > 255)) {
        return failure('workspace_invalid_request', '工作区名称或排除项无效');
      }
      const current = session();
      const picked = await dialog.showOpenDialog(window, { title: '选择只读工作区目录', properties: ['openDirectory'] });
      if (picked.canceled || !picked.filePaths[0]) return { ok: true, data: null };
      const path = await canonicalWorkspaceRoot(picked.filePaths[0]);
      const response = await current.request('/api/actions/workspace.register', {
        name: name.trim() || basename(path).slice(0, 100), path, tier: 'read', runtimeId: current.runtimeId, excludes,
      });
      const result = await response.json() as WorkspaceReply<{ workspace: Workspace }>;
      if (!result.ok) return result;
      catalog.set(current, result.data.workspace);
      return { ok: true, data: result.data.workspace };
    }),
    unregister: (id) => serialize(async () => {
      if (typeof id !== 'string') return failure('workspace_invalid_request', '工作区编号无效');
      const current = session();
      if (!catalog.find(id)) return failure('workspace_not_found', '当前运行时找不到该工作区');
      const response = await current.request('/api/actions/workspace.unregister', { id });
      const result = await response.json() as WorkspaceReply<unknown>;
      if (!result.ok) return result;
      catalog.remove(current, id);
      return { ok: true, data: null };
    }),
    list: (id, path, depth) => local?.call<WorkspaceEntry[]>('/workspace/list', { id, path, depth })
      ?? Promise.resolve(failure('local_service_unavailable', '桌面本地服务不可用')),
    search: (id, path, keyword) => local?.call<WorkspaceMatch[]>('/workspace/search', { id, path, keyword })
      ?? Promise.resolve(failure('local_service_unavailable', '桌面本地服务不可用')),
    read: (id, path, maxBytes) => local?.call<WorkspaceFile>('/workspace/read', { id, path, maxBytes, preview: true })
      ?? Promise.resolve(failure('local_service_unavailable', '桌面本地服务不可用')),
    tier: (id, tier) => serialize(async () => {
      const current = session();
      const result = await action<{ tier: Workspace['tier'] }>('tier', { workspace_id: id, tier });
      const row = catalog.find(id)?.workspace;
      if (result.ok && row) catalog.set(current, { ...row, tier: result.data.tier });
      return result;
    }),
    write: (input: WorkspaceWrite) => serialize(() => action<WorkspaceWritten>('write', input)),
    patch: (input: WorkspacePatch) => serialize(() => action<WorkspaceWritten>('patch', input)),
    restore: (input: WorkspaceRestore) => serialize(() => action<WorkspaceRestored>('restore', input)),
    restoreBatch: (input: WorkspaceRestoreBatch) => serialize(() => action<WorkspaceBatchRestored>('restore_batch', input)),
    exec: (input: WorkspaceExec) => serialize(() => action<WorkspaceExecResult>('exec', input)),
    verify: (input: WorkspaceVerify) => serialize(() => action<WorkspaceVerifyResult>('verify', input)),
    snapshots: (id) => local?.call<WorkspaceSnapshot[]>('/workspace/snapshots', { id })
      ?? Promise.resolve(failure('local_service_unavailable', '桌面本地服务不可用')),
  };

  function handle<Args extends unknown[], Result>(
    name: keyof WorkspaceBridge, execute: (...args: Args) => Promise<WorkspaceReply<Result>>,
  ) {
    ipcMain.handle('workspace:' + name, async (event, ...args: Args) => {
      const frame = event.senderFrame;
      if (window.isDestroyed() || event.sender !== window.webContents || !frame || frame !== window.webContents.mainFrame
        || new URL(frame.url).origin !== origin || !/^\/workspaces\/?$/.test(new URL(frame.url).pathname)) {
        return failure('workspace_forbidden', '当前页面不能访问本地工作区');
      }
      try { return await execute(...args); }
      catch (error) {
        if (error instanceof WorkspaceError) return failure(error.code, error.message);
        if (name === 'register' && error instanceof Error && 'code' in error) {
          const pathError = workspaceFailure(error);
          return failure(pathError.code, pathError.message);
        }
        return failure('workspace_unavailable', '工作区操作暂不可用');
      }
    });
  }
  handle('workspaces', handlers.workspaces);
  handle('register', handlers.register);
  handle('unregister', handlers.unregister);
  handle('list', handlers.list);
  handle('search', handlers.search);
  handle('read', handlers.read);
  handle('tier', handlers.tier);
  handle('write', handlers.write);
  handle('patch', handlers.patch);
  handle('restore', handlers.restore);
  handle('restoreBatch', handlers.restoreBatch);
  handle('exec', handlers.exec);
  handle('verify', handlers.verify);
  handle('snapshots', handlers.snapshots);
  window.once('closed', () => {
    for (const name of Object.keys(handlers)) ipcMain.removeHandler('workspace:' + name);
  });
}
