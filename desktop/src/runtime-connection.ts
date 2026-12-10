import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { safeStorage, type Session } from 'electron';
import { probeService } from './service-probe.js';
import { runtimeCapabilities } from './local-service.js';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/dist/workspaces.js';

const authMs = 5_000;
const heartbeatMs = 30_000;
const runtimeToken = /^rt_[A-Za-z0-9_-]{43}$/;
const ulid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

type Login = { deviceId: string; accessToken: string; expiresAt: number };
type Runtime = { runtimeId: string; token: string };
type StoredRuntime = Runtime & { deviceId: string };
type WorkspaceHandler = (command: WorkspaceCommand, runtimeId: string, signal: AbortSignal, onOutput?: (chunk: string) => void) => Promise<WorkspaceReply<unknown>>;

class LoginRequired extends Error {}
class RuntimeStorageUnavailable extends Error {}

type WorkspaceSession = {
  runtimeId: string;
  signal: AbortSignal;
  request(endpoint: '/api/workspaces' | `/api/actions/workspace.${'register' | 'unregister' | 'tier' | 'write' | 'patch' | 'restore' | 'restore_batch' | 'exec' | 'verify'}`, body?: object): Promise<Response>;
};

async function readLogin(response: Response): Promise<Login> {
  const { data } = await response.json() as { data?: { accessToken?: string } };
  const accessToken = data?.accessToken;
  if (typeof accessToken !== 'string') throw new Error('Invalid session response');
  // Only read claims from the fixed HTTPS login/refresh response. The server verifies the JWT.
  const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
    device_id?: string; exp?: number;
  };
  if (typeof payload.device_id !== 'string' || !ulid.test(payload.device_id)
    || typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp)) throw new Error('Invalid session claims');
  return { deviceId: payload.device_id, accessToken, expiresAt: payload.exp * 1_000 };
}

function isRuntime(value: unknown): value is Runtime {
  if (!value || typeof value !== 'object') return false;
  const { runtimeId, token } = value as Partial<Runtime>;
  return typeof runtimeId === 'string' && ulid.test(runtimeId) && typeof token === 'string' && runtimeToken.test(token);
}

export function createRuntimeConnection(
  session: Session, origin: string, version: string, path: string, onError: () => void, onLoginRequired: () => void,
) {
  let active: { login: Login; stop: () => void; workspaceSession: () => WorkspaceSession | undefined } | undefined;
  let stopped = false;
  let handleWorkspace: WorkspaceHandler | undefined;

  function readRuntime(deviceId: string): Runtime | undefined {
    if (!safeStorage.isEncryptionAvailable()) return;
    try {
      const saved: Partial<StoredRuntime> = JSON.parse(safeStorage.decryptString(readFileSync(path)));
      if (saved?.deviceId === deviceId && isRuntime(saved)) return saved;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) onError();
    }
  }

  function acceptLogin(login: Login) {
    if (stopped) return;
    if (active?.login.deviceId === login.deviceId) {
      active.login = login;
      return;
    }
    active?.stop();
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const deviceId = login.deviceId;
    let credential = readRuntime(deviceId);
    let workspaceSession: WorkspaceSession | undefined;
    let workspaceLifetime = new AbortController();
    let socket: WebSocket | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let attempts = 0;
    let replaced = false;

    const run = {
      login,
      workspaceSession: () => signal.aborted ? undefined : workspaceSession,
      stop() {
        lifetime.abort();
        clearTimeout(retry);
        clearTimeout(timeout);
        clearInterval(heartbeat);
        socket?.close();
      },
    };
    active = run;

    function request(endpoint: string, options: RequestInit = {}) {
      return session.fetch(new URL(endpoint, origin).href, {
        ...options, method: 'POST', bypassCustomProtocolHandlers: true, credentials: 'include',
        redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    }

    async function refreshAccess() {
      const response = await request('/api/auth/refresh');
      if (response.status === 401 || response.status === 403) throw new LoginRequired();
      if (!response.ok) throw new Error('Session temporarily unavailable');
      const fresh = await readLogin(response);
      if (fresh.deviceId !== deviceId) throw new LoginRequired();
      signal.throwIfAborted();
      run.login = fresh;
    }

    function enableWorkspaces(current: Runtime) {
      if (workspaceSession) return;
      const scope = AbortSignal.any([signal, workspaceLifetime.signal]);
      workspaceSession = {
        runtimeId: current.runtimeId,
        signal: scope,
        async request(endpoint, body) {
          scope.throwIfAborted();
          if (run.login.expiresAt <= Date.now()) await refreshAccess();
          const headers = new Headers({ Authorization: 'Bearer ' + run.login.accessToken });
          if (body) headers.set('Content-Type', 'application/json');
          if (endpoint === '/api/actions/workspace.register') headers.set('x-selfhub-runtime-token', current.token);
          return session.fetch(new URL(endpoint, origin).href, {
            method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers,
            bypassCustomProtocolHandlers: true, credentials: 'include', redirect: 'error', cache: 'no-store',
            signal: AbortSignal.any([scope, AbortSignal.timeout(
              endpoint === '/api/actions/workspace.verify' ? 28_000
                : endpoint === '/api/actions/workspace.write' || endpoint === '/api/actions/workspace.patch'
                  || endpoint === '/api/actions/workspace.restore' || endpoint === '/api/actions/workspace.restore_batch'
                  || endpoint === '/api/actions/workspace.exec' ? 27_000 : 10_000,
            )]),
          });
        },
      };
    }

    if (credential) enableWorkspaces(credential);

    async function register() {
      if (!safeStorage.isEncryptionAvailable()) throw new RuntimeStorageUnavailable();
      if (run.login.expiresAt <= Date.now()) await refreshAccess();
      const registerWithAccess = () => request('/api/runtimes/register', {
        headers: { Authorization: 'Bearer ' + run.login.accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capabilities: runtimeCapabilities, version }),
      });
      let response = await registerWithAccess();
      if (response.status === 401 || response.status === 403) {
        await refreshAccess();
        response = await registerWithAccess();
      }
      if (response.status === 401 || response.status === 403) throw new LoginRequired();
      if (!response.ok) throw new Error('Runtime registration unavailable');
      const { data } = await response.json() as { data?: unknown };
      if (!isRuntime(data)) throw new Error('Invalid runtime response');
      signal.throwIfAborted();
      try {
        const encrypted = safeStorage.encryptString(JSON.stringify({ deviceId, runtimeId: data.runtimeId, token: data.token }));
        writeFileSync(path + '.tmp', encrypted, { mode: 0o600 });
        renameSync(path + '.tmp', path);
      } catch {
        throw new RuntimeStorageUnavailable();
      }
      return data;
    }

    function retryConnection() {
      if (signal.aborted) return;
      const ceiling = Math.min(30_000, 1_000 * 2 ** Math.min(attempts++, 5));
      retry = setTimeout(() => { void connect(); }, Math.round(ceiling * (0.5 + Math.random() * 0.5)));
    }

    function promptLogin() {
      run.stop();
      onLoginRequired();
    }

    async function connect() {
      if (signal.aborted) return;
      try {
        const current = credential ?? await register();
        signal.throwIfAborted();
        credential = current;
        const url = new URL('/api/runtime/stream', origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const connection = new WebSocket(url);
        const connectionLifetime = new AbortController();
        const commandSignal = AbortSignal.any([signal, connectionLifetime.signal]);
        const commands = new Set<string>();
        socket = connection;
        let ready = false;
        let workspaceCommands = false;
        let writeCommands = false;
        let sentWorkspaceReady = false;
        function disconnected(code?: number) {
          if (socket !== connection) return;
          clearTimeout(timeout);
          clearInterval(heartbeat);
          socket = undefined;
          connectionLifetime.abort();
          if (signal.aborted) return;
          if (code === 4401) {
            workspaceLifetime.abort();
            workspaceLifetime = new AbortController();
            workspaceSession = undefined;
            try { rmSync(path, { force: true }); } catch { onError(); }
            if (replaced) return promptLogin();
            replaced = true;
            credential = undefined;
            void connect();
            return;
          }
          retryConnection();
        }
        function expireConnection() {
          disconnected();
          connection.close();
        }
        timeout = setTimeout(expireConnection, authMs + 5_000);
        connection.addEventListener('open', () => {
          if (signal.aborted || socket !== connection) return connection.close();
          clearTimeout(timeout);
          connection.send(JSON.stringify({ type: 'auth', token: current.token }));
          timeout = setTimeout(expireConnection, authMs);
        }, { once: true });
        connection.addEventListener('message', ({ data }) => {
          if (signal.aborted || socket !== connection || typeof data !== 'string') return;
          let frame: { type?: unknown; workspaceCommands?: unknown; workspaceWrites?: unknown; heartbeatVersion?: unknown; endpoint?: unknown; requestId?: unknown; method?: unknown; params?: unknown };
          try { frame = JSON.parse(data) ?? {}; } catch { return; }
          const { type } = frame;
          if (ready && type === 'service.command') {
            const { requestId, endpoint } = frame;
            if (typeof requestId !== 'string' || !/^[\da-f-]{36}$/i.test(requestId)
              || typeof endpoint !== 'string' || commands.has(requestId) || commands.size >= 4) return;
            commands.add(requestId);
            void probeService(endpoint, commandSignal).then((result) => {
              if (!commandSignal.aborted && connection.readyState === WebSocket.OPEN) {
                connection.send(JSON.stringify({ type: 'service.result', requestId, result }));
              }
            }).catch(expireConnection).finally(() => commands.delete(requestId));
            return;
          }
          if (ready && type === 'workspace.command') {
            const { requestId, method, params } = frame;
            if (typeof requestId !== 'string' || !/^[\da-f-]{36}$/i.test(requestId) || commands.has(requestId)) return;
            const send = (result: WorkspaceReply<unknown>) => {
              if (!commandSignal.aborted && connection.readyState === WebSocket.OPEN) {
                connection.send(JSON.stringify({ type: 'workspace.result', requestId, result }));
              }
            };
            if (!handleWorkspace || (method !== 'list' && method !== 'search' && method !== 'outline' && method !== 'read' && method !== 'write'
              && method !== 'patch' && method !== 'restore' && method !== 'restore_batch' && method !== 'exec' && method !== 'verify')
              || !params || typeof params !== 'object' || !('workspace_id' in params) || typeof params.workspace_id !== 'string'
              || !ulid.test(params.workspace_id)
              // exec / verify / restore_batch carry their own inputs instead of a single file path.
              || (method !== 'restore' && method !== 'restore_batch' && method !== 'exec' && method !== 'verify'
                && (!('path' in params) || typeof params.path !== 'string'))
              || ((method === 'write' || method === 'patch' || method === 'restore' || method === 'restore_batch' || method === 'verify') && !writeCommands)) {
              return send({ ok: false, error: { code: 'workspace_invalid_request', message: '无效的工作区命令' } });
            }
            if (commands.size >= 4) return send({ ok: false, error: { code: 'runtime_busy', message: '桌面运行时忙' } });
            commands.add(requestId);
            const sendChunk = (chunk: string) => {
              if (!commandSignal.aborted && connection.readyState === WebSocket.OPEN) {
                connection.send(JSON.stringify({ type: 'workspace.output', requestId, chunk }));
              }
            };
            void handleWorkspace({ type, requestId, method, params } as WorkspaceCommand, current.runtimeId, commandSignal, sendChunk)
              .catch((): WorkspaceReply<never> => (
                { ok: false, error: { code: 'workspace_operation_failed', message: '桌面文件操作失败' } }
              ))
              .then(send)
              .catch(expireConnection)
              .finally(() => commands.delete(requestId));
            return;
          }
          if (ready && type === 'heartbeat.ack') {
            clearTimeout(timeout);
            // 等服务端确认首条带版本号的心跳入库并写入 peer.version 后，再声明工作区就绪，消除版本门控竞态。
            if (!sentWorkspaceReady && handleWorkspace && workspaceCommands) {
              sentWorkspaceReady = true;
              connection.send(JSON.stringify({ type: writeCommands ? 'workspace.write_ready' : 'workspace.ready' }));
            }
            return;
          }
          if (ready || type !== 'ready') return;
          ready = true;
          enableWorkspaces(current);
          workspaceCommands = frame.workspaceCommands === true;
          writeCommands = frame.workspaceWrites === true;
          attempts = 0;
          replaced = false;
          clearTimeout(timeout);
          function sendHeartbeat() {
            if (connection.readyState !== WebSocket.OPEN) return;
            connection.send(JSON.stringify({ type: 'heartbeat', ...(frame.heartbeatVersion === true && { version }) }));
            timeout = setTimeout(expireConnection, 15_000);
          }
          if (frame.heartbeatVersion === true) sendHeartbeat();
          else if (handleWorkspace && workspaceCommands) {
            sentWorkspaceReady = true;
            connection.send(JSON.stringify({ type: writeCommands ? 'workspace.write_ready' : 'workspace.ready' }));
          }
          heartbeat = setInterval(sendHeartbeat, heartbeatMs);
        });
        connection.addEventListener('error', expireConnection, { once: true });
        connection.addEventListener('close', ({ code }) => disconnected(code), { once: true });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof LoginRequired) return promptLogin();
        onError();
        if (error instanceof RuntimeStorageUnavailable) return run.stop();
        retryConnection();
      }
    }

    void connect();
  }

  let authSequence = 0;
  return {
    workspaceSession: () => active?.workspaceSession(),
    setWorkspaceHandler(handler: WorkspaceHandler) { handleWorkspace = handler; },
    observeAuth(pathname: string, response: Response) {
      if (stopped) return;
      if ((pathname === '/api/auth/logout' && response.ok) || (pathname === '/api/auth/refresh' && response.status === 401)) {
        authSequence++;
        active?.stop();
        active = undefined;
      }
      if (response.ok && (pathname === '/api/auth/login' || pathname === '/api/auth/refresh')) {
        const sequence = ++authSequence;
        void readLogin(response.clone()).then((login) => {
          if (sequence !== authSequence) return;
          if (pathname === '/api/auth/login' && active?.login.deviceId === login.deviceId) {
            // An explicit login can resume a connection paused after credential rejection.
            active.stop();
            active = undefined;
          }
          acceptLogin(login);
        }).catch(onError);
      }
    },
    stop() {
      stopped = true;
      active?.stop();
      active = undefined;
    },
  };
}
