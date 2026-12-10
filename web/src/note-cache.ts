import type { noteDetailResponseSchema, noteListResponseSchema } from '@selfhub/shared';
import { canCacheDetail, clearNoteSnapshot, readNoteSnapshot, saveNoteSnapshot } from './offline-cache';

export type NoteList = ReturnType<typeof noteListResponseSchema.parse>['data'];
export type NoteDetail = ReturnType<typeof noteDetailResponseSchema.parse>['data'];

export class NoteCache {
  private readonly lists = new Map<string, { value: NoteList; touched: number }>();
  private readonly details = new Map<string, { value: NoteDetail; touched: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private active = true;

  constructor() {
    const saved = readNoteSnapshot();
    for (const [key, entry] of saved?.lists ?? []) this.lists.set(key, entry);
    for (const [key, entry] of saved?.details ?? []) this.details.set(key, entry);
  }

  get hasSnapshot() {
    return this.lists.size > 0 || this.details.size > 0;
  }

  clear() {
    this.active = false;
    clearTimeout(this.timer);
    this.lists.clear();
    this.details.clear();
    clearNoteSnapshot();
  }

  readList(query: string) {
    return this.lists.get(query)?.value;
  }

  saveList(query: string, list: NoteList) {
    this.remember(this.lists, query, list);
    this.schedule();
  }

  readDetail(id: string) {
    return this.details.get(id)?.value;
  }

  saveDetail(detail: NoteDetail) {
    this.remember(this.details, detail.id, detail);
    this.schedule();
  }

  removeNotes(ids: ReadonlySet<string>) {
    if (!ids.size) return;
    for (const id of ids) this.details.delete(id);
    for (const [query, entry] of this.lists) {
      const list = entry.value;
      const notes = list.notes.filter(({ id }) => !ids.has(id));
      if (notes.length !== list.notes.length) this.lists.set(query, { ...entry, value: { ...list, notes } });
    }
    this.schedule();
  }

  private remember<T>(entries: Map<string, { value: T; touched: number }>, key: string, value: T) {
    if (!this.active) return;
    entries.delete(key);
    entries.set(key, { value, touched: Date.now() });
    if (entries.size > 30) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
  }

  private schedule() {
    if (!this.active || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      saveNoteSnapshot([...this.lists], [...this.details].filter(([, entry]) => canCacheDetail(entry.value)));
    }, 300);
  }
}
