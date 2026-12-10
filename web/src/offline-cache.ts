import { noteDetailResponseSchema, noteListResponseSchema } from '@selfhub/shared';
import { noteStorage } from './platform';

const key = 'selfhub.offline.v1';
const limit = 1_500_000;
const encoder = new TextEncoder();
const detailLimit = 256 * 1024;
type List = ReturnType<typeof noteListResponseSchema.parse>['data'];
type Detail = ReturnType<typeof noteDetailResponseSchema.parse>['data'];
type Entry<T> = { value: T; touched: number };
type Snapshot = { version: 1; savedAt: number; lists: [string, Entry<List>][]; details: [string, Entry<Detail>][] };

export function readNoteSnapshot(storage = noteStorage()): Snapshot | undefined {
  try {
    const raw = storage?.getItem(key);
    if (!raw || encoder.encode(raw).length > limit) return;
    const saved = JSON.parse(raw) as Snapshot;
    if (saved.version !== 1 || !Number.isFinite(saved.savedAt) || !Array.isArray(saved.lists)
      || !Array.isArray(saved.details) || saved.lists.length > 30 || saved.details.length > 30) return;
    const lists: Snapshot['lists'] = saved.lists.map(([query, entry]) => {
      if (typeof query !== 'string' || !Number.isFinite(entry.touched)) throw new Error();
      return [query, { touched: entry.touched, value: noteListResponseSchema.parse({ ok: true, data: entry.value }).data }];
    });
    const details: Snapshot['details'] = saved.details.map(([id, entry]) => {
      if (!Number.isFinite(entry.touched)) throw new Error();
      const value = noteDetailResponseSchema.parse({ ok: true, data: entry.value }).data;
      if (id !== value.id || !canCacheDetail(value)) throw new Error();
      return [id, { touched: entry.touched, value }];
    });
    if (!lists.length && !details.length) return;
    return { version: 1, savedAt: saved.savedAt, lists, details };
  } catch { return undefined; }
}

export function canCacheDetail(detail: Detail) {
  return detail.blocks.reduce((bytes, block) => bytes + encoder.encode(block.text).length, 0) <= detailLimit;
}

export function saveNoteSnapshot(lists: Snapshot['lists'], details: Snapshot['details'], storage = noteStorage()) {
  try {
    const snapshot: Snapshot = { version: 1, savedAt: Date.now(), lists: [...lists], details: [...details] };
    for (;;) {
      if (!snapshot.lists.length && !snapshot.details.length) {
        storage?.removeItem(key);
        return;
      }
      const json = JSON.stringify(snapshot);
      if (encoder.encode(json).length <= limit) {
        storage?.setItem(key, json);
        return;
      }
      const oldestList = snapshot.lists[0]?.[1].touched ?? Infinity;
      const oldestDetail = snapshot.details[0]?.[1].touched ?? Infinity;
      (oldestList <= oldestDetail ? snapshot.lists : snapshot.details).shift();
    }
  } catch { /* Browser storage may be unavailable. */ }
}

export function clearNoteSnapshot(storage = noteStorage()) {
  try { storage?.removeItem(key); } catch { /* Browser storage may be unavailable. */ }
}
