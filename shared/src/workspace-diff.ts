import type { WorkspaceDiff } from './workspaces.js';

export function workspaceDiff(before: string, after: string): WorkspaceDiff {
  const left = before ? before.split('\n') : [];
  const right = after ? after.split('\n') : [];
  const result: WorkspaceDiff = { rows: [], added: 0, removed: 0, truncated: false };
  let budget = 24_000;
  function add(kind: WorkspaceDiff['rows'][number]['kind'], text: string) {
    if (kind === 'add') result.added++;
    if (kind === 'remove') result.removed++;
    const size = JSON.stringify(text).length;
    if (result.rows.length >= 400 || size > budget) {
      result.truncated = true;
      return;
    }
    budget -= size;
    result.rows.push({ kind, text });
  }
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (end < left.length - start && end < right.length - start
    && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  const original = left.slice(start, left.length - end);
  const updated = right.slice(start, right.length - end);
  if (start > 3 || end > 3) result.truncated = true;
  for (const line of left.slice(Math.max(0, start - 3), start)) add('context', line);
  if (left.length + right.length > 6000 || original.length * updated.length > 1_000_000) {
    result.truncated = true;
    for (const line of original) add('remove', line);
    for (const line of updated) add('add', line);
  } else {
    const width = updated.length + 1;
    const lcs = new Uint16Array((original.length + 1) * width);
    for (let i = original.length - 1; i >= 0; i--) {
      for (let j = updated.length - 1; j >= 0; j--) {
        const index = i * width + j;
        lcs[index] = original[i] === updated[j] ? 1 + lcs[index + width + 1]!
          : Math.max(lcs[index + width]!, lcs[index + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < original.length || j < updated.length) {
      if (i < original.length && j < updated.length && original[i] === updated[j]) {
        add('context', original[i++]!);
        j++;
      } else if (i < original.length && (j === updated.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) {
        add('remove', original[i++]!);
      } else {
        add('add', updated[j++]!);
      }
    }
  }
  for (const line of left.slice(left.length - end, left.length - end + Math.min(end, 3))) add('context', line);
  return result;
}
