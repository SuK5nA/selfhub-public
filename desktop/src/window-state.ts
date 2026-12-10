import { app, screen, type BrowserWindow, type Rectangle } from 'electron';
import { renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const defaultSize = { width: 1120, height: 790 };

function fitToDisplay(bounds?: Rectangle): Rectangle {
  const workArea = bounds ? screen.getDisplayMatching(bounds).workArea : screen.getPrimaryDisplay().workArea;
  const width = Math.min(bounds?.width ?? defaultSize.width, workArea.width);
  const height = Math.min(bounds?.height ?? defaultSize.height, workArea.height);
  const overlaps = bounds
    && bounds.x < workArea.x + workArea.width && bounds.x + bounds.width > workArea.x
    && bounds.y < workArea.y + workArea.height && bounds.y + bounds.height > workArea.y;
  return {
    width,
    height,
    x: overlaps ? Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - width))
      : workArea.x + Math.floor((workArea.width - width) / 2),
    y: overlaps ? Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height))
      : workArea.y + Math.floor((workArea.height - height) / 2),
  };
}

function isWindowBounds(value: unknown): value is Rectangle {
  if (!value || typeof value !== 'object') return false;
  const { x, y, width, height } = value as Partial<Rectangle>;
  return [x, y, width, height].every(Number.isSafeInteger)
    && width !== undefined && width > 0 && height !== undefined && height > 0;
}

export async function readWindowState(onError: () => void) {
  try {
    const saved: unknown = JSON.parse(await readFile(join(app.getPath('userData'), 'window-state.json'), 'utf8'));
    if (!saved || typeof saved !== 'object' || !('bounds' in saved) || !isWindowBounds(saved.bounds)
      || !('maximized' in saved) || typeof saved.maximized !== 'boolean') throw new Error('Invalid window state');
    return { bounds: fitToDisplay(saved.bounds), maximized: saved.maximized };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) onError();
    return { bounds: fitToDisplay(), maximized: false };
  }
}

export function persistWindowState(window: BrowserWindow, onError: () => void) {
  const path = join(app.getPath('userData'), 'window-state.json');
  const fit = () => {
    if (!window.isMinimized() && !window.isMaximized()) window.setBounds(fitToDisplay(window.getBounds()));
  };
  screen.on('display-removed', fit);
  screen.on('display-metrics-changed', fit);
  window.on('restore', fit);
  window.on('unmaximize', fit);

  window.on('close', () => {
    const state = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
    const temp = path + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(state), 'utf8');
      renameSync(temp, path);
    } catch {
      onError();
    }
  });
  window.once('closed', () => {
    screen.removeListener('display-removed', fit);
    screen.removeListener('display-metrics-changed', fit);
  });
}
