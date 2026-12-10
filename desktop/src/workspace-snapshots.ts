import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeUlid } from '../../shared/dist/ulid.js';
import type { WorkspaceSnapshot } from '../../shared/dist/workspaces.js';

const ulid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const hash = /^[0-9a-f]{64}$/;
type SnapshotInput = Pick<WorkspaceSnapshot, 'path' | 'reason' | 'after_sha256'>;

export function fileSha256(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function directory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid snapshot directory');
}

async function file(path: string, limit: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Invalid snapshot file');
  return readFile(path);
}

export function workspaceSnapshots(root: string, workspaceId: string) {
  if (!ulid.test(workspaceId)) throw new Error('Invalid workspace ID');
  const base = join(root, workspaceId);

  async function read(snapshotId: string) {
    if (!ulid.test(snapshotId)) return;
    await directory(root);
    await directory(base);
    const path = join(base, snapshotId);
    await directory(path);
    const meta: WorkspaceSnapshot = JSON.parse((await file(join(path, 'meta.json'), 8192)).toString('utf8'));
    if (!meta || meta.snapshot_id !== snapshotId || meta.workspace_id !== workspaceId
      || typeof meta.path !== 'string' || !meta.path || meta.path.length > 1024
      || typeof meta.created_at !== 'string' || !Number.isFinite(Date.parse(meta.created_at))
      || (meta.reason !== 'write' && meta.reason !== 'restore')
      || (meta.after_sha256 !== null && !hash.test(meta.after_sha256))
      || (meta.before_sha256 === null ? meta.before_bytes !== null
        : !hash.test(meta.before_sha256) || !Number.isInteger(meta.before_bytes) || meta.before_bytes! < 0 || meta.before_bytes! > 1024 * 1024)) {
      throw new Error('Invalid snapshot metadata');
    }
    return { meta, path };
  }

  async function list() {
    try {
      await directory(root);
      await directory(base);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const entries = await readdir(base, { withFileTypes: true });
    const rows = await Promise.all(entries.filter((entry) => entry.isDirectory() && ulid.test(entry.name))
      .map((entry) => read(entry.name).then((row) => row?.meta).catch(() => undefined)));
    return rows.filter((row) => row !== undefined).sort((a, b) =>
      b.created_at.localeCompare(a.created_at) || b.snapshot_id.localeCompare(a.snapshot_id));
  }

  async function remove(id: string) {
    if (!ulid.test(id)) throw new Error('Invalid snapshot ID');
    await directory(root);
    await directory(base);
    const path = join(base, id);
    await directory(path);
    for (const name of ['before.bin', 'meta.json']) {
      await unlink(join(path, name)).catch((error: unknown) => { if (!missing(error)) throw error; });
    }
    await rmdir(path);
  }

  return {
    list,
    async create(input: SnapshotInput, before: string | undefined) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await directory(root);
      await mkdir(base, { recursive: true, mode: 0o700 });
      await directory(base);
      const now = new Date();
      const id = encodeUlid(now.getTime(), randomBytes(10));
      const output = join(base, id);
      await mkdir(output, { mode: 0o700 });
      const bytes = before === undefined ? null : Buffer.from(before, 'utf8');
      const meta: WorkspaceSnapshot = { ...input, snapshot_id: id, workspace_id: workspaceId,
        created_at: now.toISOString(), before_sha256: bytes && fileSha256(bytes), before_bytes: bytes?.length ?? null };
      try {
        await writeFile(join(output, 'before.bin'), bytes ?? Buffer.alloc(0), { flag: 'wx', mode: 0o600, flush: true });
        await writeFile(join(output, 'meta.json'), JSON.stringify(meta), { flag: 'wx', mode: 0o600, flush: true });
        return id;
      } catch (error) {
        await remove(id).catch(() => {});
        throw error;
      }
    },
    async load(id: string) {
      const row = await read(id).catch((error: unknown) => { if (!missing(error)) throw error; });
      if (!row) return;
      const { meta, path } = row;
      const bytes = await file(join(path, 'before.bin'), 1024 * 1024);
      if (meta.before_sha256 === null && !bytes.length) return { meta, before: undefined };
      if (bytes.length !== meta.before_bytes || fileSha256(bytes) !== meta.before_sha256) throw new Error('Snapshot checksum mismatch');
      return { meta, before: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
    },
    remove,
    async prune(keep: string) {
      const rows = await list();
      const retained = [keep, ...rows.map((row) => row.snapshot_id).filter((id) => id !== keep)].slice(0, 50);
      for (const row of rows) if (!retained.includes(row.snapshot_id)) await remove(row.snapshot_id);
    },
  };
}
