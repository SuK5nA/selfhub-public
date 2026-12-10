import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, opendir, realpath, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type {
  Workspace, WorkspaceEntry, WorkspaceFile, WorkspaceMatch, WorkspacePatchEdit, WorkspaceRestoreBatchItem, WorkspaceRestored,
} from '../../shared/dist/workspaces.js';
import { workspaceDiff } from '../../shared/dist/workspace-diff.js';
import { fileSha256, workspaceSnapshots } from './workspace-snapshots.js';

const maxBytes = 1024 * 1024;
const editLimit = 40 * 1024;
const maxEntries = 4000;
const maxDepth = 12;
const binaryText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const shaPattern = /^[0-9a-f]{64}$/;
const win = process.platform === 'win32';
const builtIn = new Set([
  '.git', 'node_modules', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.config', '.mozilla', '.pki',
  'appdata', 'programdata', 'program files', 'program files (x86)', 'windows', 'windowsapps',
  'system volume information', '$recycle.bin', 'recovery', 'library', 'user data', 'tor browser',
]);
const noExcludes = new Set<string>();
const systemRoots = win
  ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
      process.env.LOCALAPPDATA, process.env.APPDATA, join(homedir(), 'AppData')]
  : ['/etc', '/proc', '/sys', '/dev', '/bin', '/sbin', '/usr', '/lib', '/lib64', '/root', '/boot', '/run', '/System'];

export class WorkspaceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export const workspaceFailure = (error: unknown) => error instanceof WorkspaceError ? error
  : new WorkspaceError(404, 'workspace_path_unavailable', '无法访问指定的本地路径');

function rejectPath() {
  return new WorkspaceError(403, 'workspace_path_forbidden', '路径超出工作区或包含系统路径、链接或排除项');
}

function contains(root: string, path: string) {
  const child = relative(root, path);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep));
}

function blockedName(name: string, excludes: Set<string>) {
  const lower = name.toLowerCase();
  return builtIn.has(lower) || excludes.has(lower)
    || /^\.env|^\.selfhub-.*\.tmp$|\.(?:pem|key|p12|pfx)$|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/.test(lower);
}

function splitPath(path: string) {
  if (path === '') return [];
  const parts = path.split(/[/\\]/);
  if (path.length > 1024 || parts.some((name) => !name || name === '.' || name === '..'
    || /[:\x00-\x1f]/.test(name) || (win && (/[ .]$|[<>"|?*]|~[0-9]/.test(name)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))))) throw rejectPath();
  return parts;
}

function validateAbsolute(path: string) {
  const drive = parse(path).root;
  if (!drive || (win && !/^[a-z]:\\$/i.test(drive)) || (win && path.slice(2).includes(':'))
    || splitPath(path.slice(drive.length)).some((name) => blockedName(name, noExcludes))
    || systemRoots.some((directory) => directory && contains(resolve(directory), path))) throw rejectPath();
}

async function inspect(path: string) {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink()) throw rejectPath();
  return info;
}

async function checkedRoot(path: string) {
  if (!isAbsolute(path) || path === parse(path).root) throw rejectPath();
  validateAbsolute(path);
  let current = parse(path).root;
  for (const name of splitPath(path.slice(current.length))) {
    current = join(current, name);
    if (!(await inspect(current)).isDirectory()) throw rejectPath();
  }
  const canonical = await realpath(path);
  validateAbsolute(canonical);
  if (relative(path, canonical) !== '') throw rejectPath();
  return canonical;
}

export async function canonicalWorkspaceRoot(path: string) {
  const canonical = await checkedRoot(path);
  const directory = await opendir(canonical);
  await directory.close();
  return canonical;
}

/**
 * 校验命令执行器的工作区根目录与相对路径参数（拒绝软链接、敏感名称、工作区外与排除项）。
 * 与文件读写共用同一套安全边界，若目标末段尚不存在则允许到已存在父目录为止均合法。
 */
export async function assertSafeExecPaths(workspace: Pick<Workspace, 'path' | 'excludes'>, paths: readonly string[]) {
  const root = await checkedRoot(workspace.path);
  const excludes = new Set(workspace.excludes.map((name) => name.toLowerCase()));
  for (const arg of paths) {
    if (arg === '.') continue;
    const parts = splitPath(arg);
    if (parts.some((part) => blockedName(part, excludes))) throw rejectPath();
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      try {
        await inspect(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') break;
        throw rejectPath();
      }
      const canonical = await realpath(current);
      if (!contains(root, canonical) || relative(current, canonical) !== '') throw rejectPath();
      validateAbsolute(canonical);
    }
  }
}

function sameIdentity(left: Awaited<ReturnType<typeof inspect>>, right: Awaited<ReturnType<typeof inspect>>) {
  return left.dev === right.dev && left.ino === right.ino && left.ino !== 0n;
}

export function workspaceFiles(workspace: Workspace, signal: AbortSignal, snapshotRoot?: string, canWrite = () => true) {
  const excludes = new Set(workspace.excludes.map((name) => name.toLowerCase()));
  const root = workspace.path;

  async function checked(path: string) {
    const parts = splitPath(path);
    signal.throwIfAborted();
    await checkedRoot(root);
    let current = root;
    if (parts.some((part) => blockedName(part, excludes))) throw rejectPath();
    for (const part of parts) {
      current = join(current, part);
      await inspect(current);
    }
    const info = await inspect(current);
    const canonical = await realpath(current);
    if (!contains(root, canonical) || relative(current, canonical) !== '') throw rejectPath();
    validateAbsolute(canonical);
    return { canonical, info };
  }

  async function read(path: string, limit = maxBytes): Promise<Omit<WorkspaceFile, 'fileBytes' | 'truncated'>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > maxBytes) {
      throw new WorkspaceError(400, 'workspace_invalid_limit', '读取上限须在 1 字节到 1 MiB 之间');
    }
    const { canonical, info } = await checked(path);
    if (!info.isFile() || info.nlink !== 1n) throw rejectPath();
    const tooLarge = () => new WorkspaceError(413, 'workspace_file_too_large', '文件超过读取大小上限');
    if (info.size > BigInt(limit)) throw tooLarge();
    const file = await open(canonical, constants.O_RDONLY | (win ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const opened = await file.stat({ bigint: true });
      const confirm = async () => {
        const latest = await checked(path);
        if (!sameIdentity(latest.info, opened) || latest.info.nlink !== 1n) throw rejectPath();
      };
      if (!opened.isFile() || opened.nlink !== 1n || !sameIdentity(info, opened)) throw rejectPath();
      await confirm();
      const buffer = Buffer.alloc(limit + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const result = await file.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!result.bytesRead) break;
        bytes += result.bytesRead;
      }
      if (bytes > limit) throw tooLarge();
      await confirm();
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytes)); }
      catch { throw new WorkspaceError(415, 'workspace_binary_file', '仅支持 UTF-8 文本文件'); }
      if (binaryText.test(text)) {
        throw new WorkspaceError(415, 'workspace_binary_file', '仅支持 UTF-8 文本文件');
      }
      return { path, text, bytes, sha256: fileSha256(buffer.subarray(0, bytes)) };
    } finally { await file.close(); }
  }

  function snapshots() {
    if (!snapshotRoot) throw new WorkspaceError(502, 'workspace_write_failed', '快照目录不可用');
    return workspaceSnapshots(snapshotRoot, workspace.id);
  }

  function ensureWritable() {
    if (workspace.tier !== 'write' || !canWrite()) throw new WorkspaceError(403, 'workspace_readonly', '工作区当前为只读');
    signal.throwIfAborted();
  }

  const conflict = () => new WorkspaceError(409, 'workspace_conflict', '文件已变更，请重新读取后再操作');

  function assertUtf8Text(text: string, limit: number) {
    if (binaryText.test(text) || Buffer.from(text, 'utf8').toString('utf8') !== text) {
      throw new WorkspaceError(415, 'workspace_binary_file', '仅支持 UTF-8 文本文件');
    }
    const bytes = Buffer.byteLength(text);
    if (bytes > limit) throw new WorkspaceError(413, 'workspace_file_too_large', '写入文本超过大小上限');
    return bytes;
  }

  function buildDiff(before: string, after: string) {
    try { return workspaceDiff(before, after); }
    catch { return { rows: [], added: 0, removed: 0, truncated: true }; }
  }

  async function change(path: string, text: string | undefined, base: string | undefined, reason: 'write' | 'restore',
    readLimit = reason === 'write' ? editLimit : maxBytes) {
    ensureWritable();
    const parts = splitPath(path);
    const name = parts.pop();
    if (!name || blockedName(name, excludes)) throw rejectPath();
    const parentPath = parts.join('/');
    const parent = await checked(parentPath);
    if (!parent.info.isDirectory()) throw rejectPath();
    const target = join(parent.canonical, name);
    const current = () => read(path, readLimit).catch((error: unknown) => {
      if (readLimit === editLimit && error instanceof WorkspaceError && error.code === 'workspace_file_too_large') {
        throw new WorkspaceError(413, 'workspace_file_too_large_to_edit', '文件较大，请在本地编辑');
      }
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
      return undefined;
    });
    const before = await current();
    if (before?.sha256 !== base) throw conflict();
    const afterHash = text === undefined ? null : fileSha256(text);
    const store = snapshots();
    const id = await store.create({ path, reason, after_sha256: afterHash }, before?.text);
    const temp = join(parent.canonical, '.selfhub-' + randomUUID() + '.tmp');
    let tempCreated = false;
    let applied = false;
    try {
      if (text !== undefined) {
        if (!sameIdentity(parent.info, (await checked(parentPath)).info)) throw conflict();
        const mode = before ? Number((await checked(path)).info.mode & 0o777n) : 0o600;
        const output = await open(temp, 'wx', mode);
        tempCreated = true;
        try {
          await output.writeFile(text, 'utf8');
          await output.sync();
        } finally { await output.close(); }
      }
      if ((await current())?.sha256 !== base || !sameIdentity(parent.info, (await checked(parentPath)).info)) throw conflict();
      ensureWritable();
      if (text === undefined) {
        await unlink(target);
      } else if (before) {
        await rename(temp, target);
        tempCreated = false;
      } else {
        try { await link(temp, target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') throw conflict();
          throw error;
        }
      }
      applied = true;
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(502, 'workspace_write_failed', '无法安全提交文件变更');
    } finally {
      if (tempCreated) {
        const latest = await checked(parentPath).catch(() => undefined);
        if (latest && sameIdentity(parent.info, latest.info)) await unlink(temp).catch(() => {});
      }
      if (!applied) await store.remove(id).catch(() => {});
    }
    await store.prune(id).catch(() => {});
    return { id, before: before?.text ?? '', sha256: afterHash };
  }

  async function* entries(path: string, depth: number): AsyncGenerator<WorkspaceEntry> {
    let visited = 0;
    const pending = [{ path, depth }];
    for (const directory of pending) {
      const found: WorkspaceEntry[] = [];
      try {
        const { canonical, info } = await checked(directory.path);
        if (!info.isDirectory()) throw rejectPath();
        const stream = await opendir(canonical);
        try {
          if (!sameIdentity(info, (await checked(directory.path)).info)) throw rejectPath();
          for await (const entry of stream) {
            signal.throwIfAborted();
            if (++visited > maxEntries) break;
            if (blockedName(entry.name, excludes)) continue;
            if (!entry.isDirectory() && !entry.isFile()) continue;
            const child = directory.path ? directory.path + '/' + entry.name : entry.name;
            found.push({ path: child, kind: entry.isDirectory() ? 'directory' : 'file' });
          }
          if (!sameIdentity(info, (await checked(directory.path)).info)) throw rejectPath();
        } finally {
          await stream.close().catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ERR_DIR_CLOSED') throw error;
          });
        }
      } catch (error) {
        if (directory === pending[0] || (!(error instanceof WorkspaceError) && !(error instanceof Error && 'code' in error
          && ['ENOENT', 'EPERM', 'EACCES', 'ENOTDIR'].includes(String(error.code))))) throw error;
        continue;
      }
      for (const entry of found) {
        yield entry;
        if (entry.kind === 'directory' && directory.depth > 1) pending.push({ path: entry.path, depth: directory.depth - 1 });
      }
      if (visited >= maxEntries) return;
    }
  }

  async function prepareRestore(id: string, base: string | null) {
    if (base !== null && !shaPattern.test(base)) throw conflict();
    const source = await snapshots().load(id);
    if (!source) throw new WorkspaceError(404, 'workspace_snapshot_not_found', '快照不存在');
    if (source.before === undefined && (base === null || source.meta.reason !== 'write' || source.meta.after_sha256 !== base)) {
      throw conflict();
    }
    if (source.before !== undefined && binaryText.test(source.before)) throw rejectPath();
    const { path } = source.meta;
    const current = await read(path, maxBytes).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
      throw error;
    });
    if ((current?.sha256 ?? null) !== base) throw conflict();
    return { id, path, before: source.before, base: base ?? undefined };
  }

  return {
    read,
    async write(path: string, text: string, base?: string) {
      ensureWritable();
      if (base !== undefined && !shaPattern.test(base)) throw conflict();
      const bytes = assertUtf8Text(text, 256 * 1024);
      const result = await change(path, text, base, 'write');
      return { path, bytes, sha256: result.sha256!, snapshot_id: result.id, diff: buildDiff(result.before, text) };
    },
    async patch(path: string, edits: readonly WorkspacePatchEdit[], base: string) {
      ensureWritable();
      if (!shaPattern.test(base)) throw conflict();
      if (!edits.length || edits.length > 20) {
        throw new WorkspaceError(400, 'workspace_invalid_request', '替换片段数量须在 1 到 20 条之间');
      }
      const before = await read(path, maxBytes);
      if (before.sha256 !== base) throw conflict();
      let next = before.text;
      for (const edit of edits) {
        if (!edit.old_text || edit.old_text === edit.new_text) {
          throw new WorkspaceError(400, 'workspace_invalid_request', '待替换片段不能为空且须与原文本不同');
        }
        const index = next.indexOf(edit.old_text);
        if (index < 0) throw new WorkspaceError(409, 'workspace_patch_not_found', '找不到待替换的原文本片段');
        if (next.indexOf(edit.old_text, index + 1) >= 0) {
          throw new WorkspaceError(409, 'workspace_patch_ambiguous', '待替换片段在文件中出现多次，请提供更长上下文');
        }
        next = next.slice(0, index) + edit.new_text + next.slice(index + edit.old_text.length);
      }
      const bytes = assertUtf8Text(next, maxBytes);
      const result = await change(path, next, base, 'write', maxBytes);
      return { path, bytes, sha256: result.sha256!, snapshot_id: result.id, diff: buildDiff(result.before, next) };
    },
    async restore(id: string, base: string) {
      ensureWritable();
      if (!shaPattern.test(base)) throw conflict();
      const target = await prepareRestore(id, base);
      const result = await change(target.path, target.before, target.base, 'restore');
      return { path: target.path, sha256: result.sha256, restored_from: id, backup_snapshot_id: result.id };
    },
    async restoreBatch(items: readonly WorkspaceRestoreBatchItem[]) {
      ensureWritable();
      if (!items.length || items.length > 20) {
        throw new WorkspaceError(400, 'workspace_invalid_request', '批量恢复数量须在 1 到 20 项之间');
      }
      const seenSnapshots = new Set<string>();
      const seenPaths = new Set<string>();
      const prepared: Awaited<ReturnType<typeof prepareRestore>>[] = [];
      // 第一阶段预检全部快照与当前文件哈希，任一项冲突或越界则整批拒绝，不修改工作区文件。
      for (const item of items) {
        if (seenSnapshots.has(item.snapshot_id)) {
          throw new WorkspaceError(400, 'workspace_invalid_request', '批量恢复中存在重复快照');
        }
        seenSnapshots.add(item.snapshot_id);
        const plan = await prepareRestore(item.snapshot_id, item.base_sha256);
        const key = win ? plan.path.toLowerCase() : plan.path;
        if (seenPaths.has(key)) {
          throw new WorkspaceError(400, 'workspace_invalid_request', '同一文件只能选择一条恢复快照');
        }
        seenPaths.add(key);
        prepared.push(plan);
      }
      const restored: WorkspaceRestored[] = [];
      for (const plan of prepared) {
        const result = await change(plan.path, plan.before, plan.base, 'restore');
        restored.push({ path: plan.path, sha256: result.sha256, restored_from: plan.id, backup_snapshot_id: result.id });
      }
      return { restored };
    },
    snapshots: () => snapshots().list(),
    async preview(path: string, maxReadBytes?: number, range?: { start_line?: number; end_line?: number }): Promise<WorkspaceFile> {
      const file = await read(path, maxReadBytes);
      const raw = Buffer.from(file.text, 'utf8');
      const lines = file.text.split(/\r?\n/);
      const totalLines = lines.length;
      const limit = editLimit;
      if (range?.start_line !== undefined || range?.end_line !== undefined) {
        const startLine = Math.max(1, range.start_line ?? 1);
        const requestedEnd = Math.min(totalLines, range.end_line ?? totalLines);
        if (startLine > requestedEnd) {
          return {
            path, text: '', bytes: 0, fileBytes: raw.length,
            truncated: totalLines > 0, sha256: file.sha256,
            start_line: startLine, end_line: requestedEnd, total_lines: totalLines,
          };
        }
        const selected = lines.slice(startLine - 1, requestedEnd);
        let text = '';
        let bytes = 0;
        let actualEnd = startLine - 1;
        let cutByBytes = false;
        for (const line of selected) {
          const piece = (actualEnd >= startLine ? '\n' : '') + line;
          const pieceBytes = Buffer.byteLength(piece, 'utf8');
          if (bytes + pieceBytes > limit) {
            cutByBytes = true;
            break;
          }
          text += piece;
          bytes += pieceBytes;
          actualEnd += 1;
        }
        return {
          path, text, bytes, fileBytes: raw.length,
          truncated: cutByBytes || startLine > 1 || actualEnd < totalLines,
          sha256: file.sha256,
          start_line: startLine,
          end_line: Math.max(startLine, actualEnd),
          total_lines: totalLines,
        };
      }
      let end = Math.min(raw.length, limit);
      while (end < raw.length && (raw[end]! & 0xc0) === 0x80) end--;
      return {
        path, text: raw.subarray(0, end).toString('utf8'), bytes: end,
        fileBytes: raw.length, truncated: raw.length > limit, sha256: file.sha256,
        total_lines: totalLines,
      };
    },
    async list(path: string, depth: number) {
      if (!Number.isInteger(depth) || depth < 1 || depth > maxDepth) {
        throw new WorkspaceError(400, 'workspace_invalid_depth', '目录深度须在 1 到 12 之间');
      }
      const result: WorkspaceEntry[] = [];
      for await (const entry of entries(path, depth)) result.push(entry);
      return result;
    },
    async search(path: string, keyword: string) {
      if (!keyword.trim() || keyword.length > 200) throw new WorkspaceError(400, 'workspace_invalid_keyword', '请输入 1 到 200 个字符');
      const hits: WorkspaceMatch[] = [];
      const needle = keyword.toLowerCase();
      let bytes = 0;
      for await (const entry of entries(path, maxDepth)) {
        signal.throwIfAborted();
        if (entry.kind !== 'file') continue;
        let file: Awaited<ReturnType<typeof read>>;
        try { file = await read(entry.path); }
        catch { continue; }
        bytes += file.bytes;
        for (const [index, line] of file.text.split('\n').entries()) {
          const match = line.toLowerCase().indexOf(needle);
          if (match < 0) continue;
          hits.push({ path: entry.path, line: index + 1, excerpt: line.slice(Math.max(0, match - 40), match + 200) });
          if (hits.length === 200) return hits;
        }
        if (bytes >= 32 * maxBytes) break;
      }
      return hits;
    },
    async outline(path: string) {
      const results: Array<{ path: string; symbols: Array<{ line: number; kind: string; name: string }> }> = [];
      const sourceExt = /\.(?:[cm]?[jt]sx?)$/i;
      const exportPattern = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/;
      for await (const entry of entries(path, 6)) {
        signal.throwIfAborted();
        if (entry.kind !== 'file' || !sourceExt.test(entry.path)) continue;
        let file: Awaited<ReturnType<typeof read>>;
        try { file = await read(entry.path, 128 * 1024); }
        catch { continue; }
        const symbols: Array<{ line: number; kind: string; name: string }> = [];
        for (const [index, line] of file.text.split(/\r?\n/).entries()) {
          const match = exportPattern.exec(line);
          if (!match) continue;
          symbols.push({ line: index + 1, kind: match[1]!, name: match[2]! });
          if (symbols.length >= 60) break;
        }
        if (symbols.length > 0) results.push({ path: entry.path, symbols });
        if (results.length >= 60) break;
      }
      return results;
    },
  };
}
