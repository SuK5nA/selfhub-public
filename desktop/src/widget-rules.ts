import type { WidgetDetachOptions } from '../../shared/dist/cards.js';

export const widgetIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const desktopPageRoute = /^\/(?:login|devices|sync|tasks|ai|activity|connectors|workspaces|services|cards|settings|notes(?:\/(?:new|[0-7][0-9A-HJKMNP-TV-Z]{25}(?:\/edit)?))?|widget\/[0-7][0-9A-HJKMNP-TV-Z]{25})?\/?$/;

export function isValidWidgetId(value: unknown): value is string {
  return typeof value === 'string' && widgetIdPattern.test(value);
}

export function isAllowedDesktopPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return url !== null && url.origin === origin && (desktopPageRoute.test(url.pathname) || url.pathname === '/index.html');
}

export function isAllowedWidgetNavigation(origin: string, expectedCardId: string, address: string): boolean {
  if (!isValidWidgetId(expectedCardId)) return false;
  const url = URL.parse(address);
  return url !== null && url.origin === origin && url.pathname === `/widget/${expectedCardId}`;
}

export function sanitizeWidgetBounds(
  options: WidgetDetachOptions | undefined,
  workArea: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const rawW = typeof options?.width === 'number' && Number.isFinite(options.width) ? Math.round(options.width) : 340;
  const rawH = typeof options?.height === 'number' && Number.isFinite(options.height) ? Math.round(options.height) : 280;
  const width = Math.max(260, Math.min(680, Math.min(workArea.width, rawW)));
  const height = Math.max(160, Math.min(720, Math.min(workArea.height, rawH)));
  const defaultX = workArea.x + Math.max(0, workArea.width - width - 24);
  const defaultY = workArea.y + 48;
  const rawX = typeof options?.x === 'number' && Number.isFinite(options.x) ? Math.round(options.x) : defaultX;
  const rawY = typeof options?.y === 'number' && Number.isFinite(options.y) ? Math.round(options.y) : defaultY;
  const x = Math.max(workArea.x, Math.min(workArea.x + Math.max(0, workArea.width - width), rawX));
  const y = Math.max(workArea.y, Math.min(workArea.y + Math.max(0, workArea.height - height), rawY));
  return { x, y, width, height };
}
