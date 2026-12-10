import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Workspace, WorkspaceExec, WorkspacePatchEdit, WorkspaceReply, WorkspaceRestoreBatchItem, WorkspaceVerify } from '../../shared/dist/workspaces.js';
import { workspaceFailure, WorkspaceError, workspaceFiles } from './workspace-files.js';
import { workspaceExec, workspaceVerify } from './workspace-exec.js';

const host = '127.0.0.1';
export const runtimeCapabilities = [
  'workspace.read', 'workspace.write', 'workspace.patch', 'workspace.restore', 'workspace.restore_batch',
  'workspace.snapshots', 'workspace.exec', 'workspace.verify',
];

function send(reply: ServerResponse, status: number, body: object) {
  reply.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }).end(JSON.stringify(body));
}

const mutationRoutes = new Set(['/workspace/write', '/workspace/patch', '/workspace/restore', '/workspace/restore-batch', '/workspace/verify']);
const fileRoutes = new Set(['/workspace/list', '/workspace/search', '/workspace/outline', '/workspace/read', '/workspace/snapshots', '/workspace/exec', ...mutationRoutes]);

async function readBody(request: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new WorkspaceError(413, 'workspace_request_too_large', '本地请求超过大小上限');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new WorkspaceError(400, 'workspace_invalid_request', '本地请求格式有误'); }
}

export async function startLocalService(
  version: string, onError: () => void,
  findWorkspace: (id: string) => { workspace: Workspace; signal: AbortSignal } | undefined,
  countWorkspaces: () => number,
  snapshotRoot?: string,
) {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + token);
  let port = 0;
  async function dispatch(request: IncomingMessage, reply: ServerResponse) {
    const presented = Buffer.from(request.headers.authorization ?? '');
    if (request.headers.host !== host + ':' + port || request.headers.origin !== undefined
      || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return send(reply, 401, { ok: false, error: { code: 'unauthorized', message: '本地令牌无效' } });
    }
    if (request.method === 'GET' && request.url === '/status') {
      return send(reply, 200, { ok: true, data: { version, capabilities: runtimeCapabilities, workspaceCount: countWorkspaces() } });
    }
    if (request.method !== 'POST' || !fileRoutes.has(request.url ?? '')) {
      throw new WorkspaceError(404, 'not_found', '本地端点不存在');
    }
    const route = request.url ?? '';
    const write = mutationRoutes.has(route);
    const body = await readBody(request,
      route === '/workspace/write' || route === '/workspace/patch' ? 2 * 1024 * 1024
        : route === '/workspace/restore-batch' ? 64 * 1024 : 8192) as {
      id?: unknown; path?: unknown; depth?: unknown; keyword?: unknown; maxBytes?: unknown; preview?: unknown;
      start_line?: unknown; end_line?: unknown;
      text?: unknown; base?: unknown; edits?: unknown; snapshot?: unknown; items?: unknown; command?: unknown; argv?: unknown;
    } | null;
    if (!body || typeof body.id !== 'string') {
      throw new WorkspaceError(400, 'workspace_invalid_request', '工作区和相对路径无效');
    }
    const scope = findWorkspace(body.id);
    if (!scope) throw new WorkspaceError(404, 'workspace_not_found', '当前运行时找不到该工作区');
    const cancelled = new AbortController();
    reply.once('close', () => cancelled.abort());
    const routeTimeout = route === '/workspace/verify' ? 21_000 : write ? 19_000 : 25_000;
    const signal = AbortSignal.any([scope.signal, cancelled.signal, AbortSignal.timeout(routeTimeout)]);
    const files = workspaceFiles(scope.workspace, signal, snapshotRoot, () => {
      const current = findWorkspace(body.id as string);
      return current?.signal === scope.signal && current.workspace.path === scope.workspace.path
        && current.workspace.tier === 'write';
    });
    if (write && scope.workspace.tier !== 'write') {
      throw new WorkspaceError(403, 'workspace_readonly', '工作区当前为只读');
    }
    const streamOutput = (route === '/workspace/exec' || route === '/workspace/verify')
      && request.headers['x-selfhub-stream'] === '1';
    if (streamOutput && !reply.headersSent) {
      reply.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    }
    const onChunk = streamOutput
      ? (chunk: string) => { if (!reply.destroyed) reply.write(JSON.stringify({ chunk }) + '\n'); }
      : undefined;
    let data: unknown;
    if (route === '/workspace/exec' || route === '/workspace/verify') {
      // exec / verify carries command + argv instead of a path, so it is validated on its own branch.
      const argv = Array.isArray(body.argv) ? body.argv : [];
      if (typeof body.command !== 'string' || argv.some((arg) => typeof arg !== 'string')) {
        throw new WorkspaceError(400, 'workspace_invalid_request', '本地请求参数无效');
      }
      data = route === '/workspace/exec'
        ? await workspaceExec(scope.workspace, signal, onChunk)({
            workspace_id: body.id as string, command: body.command as WorkspaceExec['command'], argv: argv as string[],
          })
        : await workspaceVerify(scope.workspace, signal, onChunk)({
            workspace_id: body.id as string, command: body.command as WorkspaceVerify['command'], argv: argv as string[],
          });
      if (streamOutput) {
        if (!reply.destroyed) reply.end(JSON.stringify({ result: { ok: true, data } }) + '\n');
        return;
      }
    } else if (route === '/workspace/snapshots') {
      data = await files.snapshots();
    } else if (route === '/workspace/restore' && typeof body.snapshot === 'string' && typeof body.base === 'string') {
      data = await locked(body.id, () => files.restore(body.snapshot as string, body.base as string));
    } else if (route === '/workspace/restore-batch' && Array.isArray(body.items)
      && body.items.every((item): item is WorkspaceRestoreBatchItem => Boolean(item) && typeof item === 'object'
        && typeof (item as Partial<WorkspaceRestoreBatchItem>).snapshot_id === 'string'
        && ((item as Partial<WorkspaceRestoreBatchItem>).base_sha256 === null
          || typeof (item as Partial<WorkspaceRestoreBatchItem>).base_sha256 === 'string'))) {
      data = await locked(body.id, () => files.restoreBatch(body.items as WorkspaceRestoreBatchItem[]));
    } else if (typeof body.path !== 'string') {
      throw new WorkspaceError(400, 'workspace_invalid_request', '本地请求参数无效');
    } else if (route === '/workspace/write' && typeof body.text === 'string' && (body.base === undefined || typeof body.base === 'string')) {
      const { path, text, base } = body;
      data = await locked(body.id, () => files.write(path, text, base));
    } else if (route === '/workspace/patch' && typeof body.base === 'string' && Array.isArray(body.edits)
      && body.edits.every((edit): edit is WorkspacePatchEdit => Boolean(edit) && typeof edit === 'object'
        && typeof (edit as Partial<WorkspacePatchEdit>).old_text === 'string'
        && typeof (edit as Partial<WorkspacePatchEdit>).new_text === 'string')) {
      const { path, edits, base } = body;
      data = await locked(body.id, () => files.patch(path, edits, base));
    } else if (request.url === '/workspace/list' && typeof body.depth === 'number') {
      data = await files.list(body.path, body.depth);
    } else if (request.url === '/workspace/search' && typeof body.keyword === 'string') {
      data = await files.search(body.path, body.keyword);
    } else if (request.url === '/workspace/outline') {
      data = await files.outline(body.path);
    } else if (request.url === '/workspace/read' && (body.maxBytes === undefined || typeof body.maxBytes === 'number')) {
      const range = body.preview === true && (typeof body.start_line === 'number' || typeof body.end_line === 'number')
        ? {
          ...(typeof body.start_line === 'number' && { start_line: body.start_line }),
          ...(typeof body.end_line === 'number' && { end_line: body.end_line }),
        } : undefined;
      data = body.preview === true ? await files.preview(body.path, body.maxBytes, range) : await files.read(body.path, body.maxBytes);
    } else {
      throw new WorkspaceError(400, 'workspace_invalid_request', '本地请求参数无效');
    }
    if (!write) {
      signal.throwIfAborted();
      const current = findWorkspace(body.id);
      if (current?.signal !== scope.signal || current.workspace.path !== scope.workspace.path) {
        throw new WorkspaceError(404, 'workspace_not_found', '工作区登记已变更');
      }
    }
    send(reply, 200, { ok: true, data });
  }

  const activeWrites = new Set<string>();
  async function locked<T>(id: string, work: () => Promise<T>) {
    if (activeWrites.has(id)) throw new WorkspaceError(429, 'runtime_busy', '工作区正在执行其他写入');
    activeWrites.add(id);
    try { return await work(); } finally { activeWrites.delete(id); }
  }

  const server = createServer({ requestTimeout: 5_000, keepAliveTimeout: 1_000 }, (request, reply) => {
    void dispatch(request, reply).catch((error: unknown) => {
      const failure = mutationRoutes.has(request.url ?? '') && !(error instanceof WorkspaceError)
        && (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
        ? (request.url === '/workspace/verify'
            ? new WorkspaceError(502, 'workspace_exec_failed', '无法执行本地验证命令')
            : new WorkspaceError(502, 'workspace_write_failed', '无法完成文件或快照操作'))
        : workspaceFailure(error);
      if (!reply.destroyed) {
        if (reply.headersSent) {
          reply.end(JSON.stringify({ result: { ok: false, error: { code: failure.code, message: failure.message } } }) + '\n');
        } else {
          send(reply, failure.status, { ok: false, error: { code: failure.code, message: failure.message } });
        }
      }
    });
  });
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.removeListener('error', reject);
      server.on('error', onError);
      resolve();
    });
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Local address unavailable');
    port = address.port;
    return {
      stop,
      async call<T>(endpoint: '/workspace/list' | '/workspace/search' | '/workspace/outline' | '/workspace/read' | '/workspace/write'
        | '/workspace/patch' | '/workspace/restore' | '/workspace/restore-batch' | '/workspace/snapshots'
        | '/workspace/exec' | '/workspace/verify', body: object, signal?: AbortSignal) {
        const response = await fetch('http://' + host + ':' + port + endpoint, {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), redirect: 'error',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(27_000)]) : AbortSignal.timeout(27_000),
        });
        return await response.json() as WorkspaceReply<T>;
      },
      async callStream<T>(
        endpoint: '/workspace/exec' | '/workspace/verify',
        body: object,
        onChunk: (chunk: string) => void,
        signal?: AbortSignal,
      ): Promise<WorkspaceReply<T>> {
        const response = await fetch('http://' + host + ':' + port + endpoint, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-selfhub-stream': '1' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(27_000)]) : AbortSignal.timeout(27_000),
        });
        if (!response.body) return await response.json() as WorkspaceReply<T>;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalReply: WorkspaceReply<T> | undefined;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as { chunk?: string; result?: WorkspaceReply<T> };
            if (typeof parsed.chunk === 'string') onChunk(parsed.chunk);
            if (parsed.result) finalReply = parsed.result;
          }
        }
        return finalReply ?? { ok: false, error: { code: 'workspace_exec_failed', message: '本地命令流未返回结果' } };
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}
