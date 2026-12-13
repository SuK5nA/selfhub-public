import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  budgetSummarySchema,
  modelProfileListResponseSchema,
  uiThemeResponseSchema,
  type BudgetSummary,
  type DesktopUpdateStatus,
  type ModelProfileSummary,
} from '@selfhub/shared';
import { ConnectorPage } from './connector-page';
import { DevicePage } from './devices';
import { Icon } from './icons';
import { resetHomeLayout } from './layout-prefs';
import { ModelProfilesManager } from './model-profiles-manager';
import type { NoteSyncState } from './notes';
import { desktopShell } from './platform';
import { jsonPost, useOnline, type ApiRequest } from './task-page';
import {
  THEME_PRESETS,
  THEME_PRESET_COLORS,
  UI_COLOR_FIELDS,
  UI_COLOR_SWATCHES,
  applyUiThemeConfig,
  resolveUiThemeColors,
  triggerThemeRefresh,
  type ThemePresetId,
  type UiThemeColorKey,
  type UiThemeColors,
  type UiThemePayload,
} from './theme-preset';

const syncDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

export function SyncStatusView({ sync }: { sync: NoteSyncState }) {
  return (
    <dl className="sync-status kv">
      <div>
        <dt>已同步事件编号</dt>
        <dd className="big-stat">{sync.lastSuccessAt ? sync.cursor : '尚未同步'}</dd>
      </div>
      <div>
        <dt>上次成功时间</dt>
        <dd className="mono">{sync.lastSuccessAt
          ? <time dateTime={sync.lastSuccessAt}>{syncDateFormat.format(new Date(sync.lastSuccessAt))}</time>
          : '尚未同步'}</dd>
      </div>
      <div>
        <dt>同步错误</dt>
        <dd className={sync.lastError ? 'error' : undefined} style={{ color: sync.lastError ? 'var(--bad)' : 'var(--ok)', fontWeight: 700 }}>
          {sync.lastError ?? '无'}
        </dd>
      </div>
    </dl>
  );
}

export function SettingsPage({
  request,
  offline,
  sync,
  theme,
  uiTheme,
  desktopStatus,
  onSelectTheme,
  onLogout,
}: {
  request: ApiRequest;
  offline: boolean;
  sync: NoteSyncState;
  theme: ThemePresetId;
  uiTheme: UiThemePayload;
  desktopStatus?: DesktopUpdateStatus;
  onSelectTheme: (id: ThemePresetId) => void;
  onLogout: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const networkOnline = useOnline();
  const online = networkOnline && !offline;

  const [profiles, setProfiles] = useState<ModelProfileSummary[]>([]);
  const [secretConfigured, setSecretConfigured] = useState(false);
  const [budget, setBudget] = useState<BudgetSummary>();
  const [layoutNotice, setLayoutNotice] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);

  const [draftTheme, setDraftTheme] = useState<UiThemePayload>(uiTheme);
  const [themeVersion, setThemeVersion] = useState(0);
  const [savingTheme, setSavingTheme] = useState(false);
  const [themeNotice, setThemeNotice] = useState('');
  const [themeError, setThemeError] = useState('');
  const [lastThemeSeq, setLastThemeSeq] = useState<string>();
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [modelsOpen, setModelsOpen] = useState(false);
  const [connectorsMounted, setConnectorsMounted] = useState(false);
  const [devicesMounted, setDevicesMounted] = useState(false);

  useEffect(() => {
    setDraftTheme(uiTheme);
  }, [uiTheme]);

  const loadThemeVersion = useCallback(async (signal?: AbortSignal) => {
    if (!online) return;
    const res = await request('/api/ui-theme', { signal }).catch(() => undefined);
    if (!res?.ok || signal?.aborted) return;
    const parsed = uiThemeResponseSchema.safeParse(await res.json());
    if (parsed.success) {
      setThemeVersion(parsed.data.data.version);
      setDraftTheme({
        base_preset: parsed.data.data.base_preset,
        colors: parsed.data.data.colors,
        radius: parsed.data.data.radius,
      });
    }
  }, [online, request]);

  const loadModelData = useCallback(async (signal?: AbortSignal) => {
    if (!online) return;
    const [profilesRes, budgetRes] = await Promise.allSettled([
      request('/api/model-profiles', { signal }),
      request('/api/budget', { signal }),
    ]);
    if (signal?.aborted) return;
    if (profilesRes.status === 'fulfilled' && profilesRes.value.ok) {
      const parsed = modelProfileListResponseSchema.safeParse(await profilesRes.value.json());
      if (parsed.success) {
        setProfiles(parsed.data.data.profiles);
        setSecretConfigured(parsed.data.data.secret_configured);
      }
    }
    if (budgetRes.status === 'fulfilled' && budgetRes.value.ok) {
      const parsed = budgetSummarySchema.safeParse(((await budgetRes.value.json()) as { data?: unknown }).data);
      if (parsed.success) setBudget(parsed.data);
    }
  }, [online, request]);

  useEffect(() => {
    const controller = new AbortController();
    void loadModelData(controller.signal);
    void loadThemeVersion(controller.signal);
    return () => controller.abort();
  }, [loadModelData, loadThemeVersion]);

  function previewDraft(next: UiThemePayload) {
    setDraftTheme(next);
    applyUiThemeConfig(next, false);
    setThemeError('');
  }

  function updateDraftColor(key: UiThemeColorKey, hex: string) {
    previewDraft({
      ...draftTheme,
      colors: { ...draftTheme.colors, [key]: hex.toLowerCase() },
    });
  }

  function clearDraftColor(key: UiThemeColorKey) {
    const nextColors: UiThemeColors = { ...draftTheme.colors };
    delete nextColors[key];
    previewDraft({ ...draftTheme, colors: nextColors });
  }

  async function saveCustomTheme() {
    if (!online || savingTheme) return;
    setSavingTheme(true);
    setThemeError('');
    setThemeNotice('');
    try {
      const allKeys: UiThemeColorKey[] = ['bg', 'panel', 'panel2', 'text', 'muted', 'accent', 'ok', 'warn', 'bad'];
      const clearColors = allKeys.filter((k) => draftTheme.colors[k] === undefined);
      const response = await request('/api/actions/ui_theme.update', jsonPost({
        ...(themeVersion > 0 && { base_version: themeVersion }),
        base_preset: draftTheme.base_preset,
        colors: draftTheme.colors,
        ...(clearColors.length > 0 && { clear_colors: clearColors }),
        radius: draftTheme.radius,
      }));
      const body = await response.json() as {
        ok?: boolean;
        data?: { version?: number; seq?: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? '保存外观配色失败');
      if (typeof body.data?.version === 'number') setThemeVersion(body.data.version);
      if (body.data?.seq) setLastThemeSeq(body.data.seq);
      applyUiThemeConfig(draftTheme, true);
      triggerThemeRefresh();
      setThemeNotice('自定义配色已保存并全端同步。');
    } catch (failure) {
      setThemeError(failure instanceof Error ? failure.message : '保存外观配色失败');
    } finally {
      setSavingTheme(false);
    }
  }

  async function resetCustomTheme() {
    if (!online || savingTheme) return;
    setSavingTheme(true);
    setThemeError('');
    setThemeNotice('');
    try {
      const response = await request('/api/actions/ui_theme.reset', jsonPost({
        base_preset: draftTheme.base_preset,
      }));
      const body = await response.json() as {
        ok?: boolean;
        data?: { version?: number; seq?: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? '恢复默认失败');
      const resetPayload: UiThemePayload = { base_preset: draftTheme.base_preset, colors: {}, radius: null };
      setDraftTheme(resetPayload);
      if (typeof body.data?.version === 'number') setThemeVersion(body.data.version);
      if (body.data?.seq) setLastThemeSeq(body.data.seq);
      applyUiThemeConfig(resetPayload, true);
      triggerThemeRefresh();
      setThemeNotice('已恢复为基底预设默认配色与圆角。');
    } catch (failure) {
      setThemeError(failure instanceof Error ? failure.message : '恢复默认失败');
    } finally {
      setSavingTheme(false);
    }
  }

  async function undoLastTheme() {
    if (!online || savingTheme || !lastThemeSeq) return;
    setSavingTheme(true);
    setThemeError('');
    setThemeNotice('');
    try {
      const response = await request(`/api/events/${lastThemeSeq}/undo`, jsonPost());
      const body = await response.json() as { ok?: boolean; error?: { message?: string } };
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? '撤销配色失败');
      setLastThemeSeq(undefined);
      await loadThemeVersion();
      triggerThemeRefresh();
      setThemeNotice('已撤销上次外观改动。');
    } catch (failure) {
      setThemeError(failure instanceof Error ? failure.message : '撤销配色失败');
    } finally {
      setSavingTheme(false);
    }
  }

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  }

  const effectiveColors = resolveUiThemeColors(draftTheme);
  const overrideCount = Object.keys(draftTheme.colors).length + (draftTheme.radius !== null ? 1 : 0);

  return (
    <div className="col" style={{ gap: 'var(--gap)' }}>
      {desktopStatus && (
        <section id="desktop-update" className="card col" style={{ gap: 10 }} aria-labelledby="settings-desktop-ver">
          <div className="row w">
            <h2 id="settings-desktop-ver" style={{ margin: 0, fontSize: 15 }}>桌面客户端与更新</h2>
            <span className="bd info mono">v{desktopStatus.version}</span>
            {desktopStatus.phase === 'current' && <span className="bd ok">已是最新</span>}
            {desktopStatus.phase === 'checking' && <span className="bd info">检查中…</span>}
            {desktopStatus.phase === 'downloading' && (
              <span className="bd warn">正在下载 v{desktopStatus.availableVersion ?? ''} · {desktopStatus.percent ?? 0}%</span>
            )}
            {desktopStatus.phase === 'downloaded' && (
              <span className="bd ok">v{desktopStatus.availableVersion ?? ''} 已下载就绪</span>
            )}
            {desktopStatus.phase === 'error' && <span className="bd bad">更新检查失败</span>}
            <span className="sp" />
            {desktopStatus.phase === 'downloaded' ? (
              <button
                type="button"
                className="btn ok sm"
                onClick={() => { void desktopShell()?.installUpdate(); }}
              >
                重启安装 v{desktopStatus.availableVersion ?? ''}
              </button>
            ) : (
              <button
                type="button"
                className="btn ghost sm"
                disabled={desktopStatus.phase === 'checking' || desktopStatus.phase === 'downloading' || desktopStatus.phase === 'unavailable'}
                onClick={() => { void desktopShell()?.checkForUpdates(); }}
              >
                {desktopStatus.phase === 'checking'
                  ? '正在检查…'
                  : desktopStatus.phase === 'downloading'
                    ? `下载中 ${desktopStatus.percent ?? 0}%`
                    : '检查更新'}
              </button>
            )}
          </div>
          {desktopStatus.phase === 'downloading' && (
            <div className="pbar"><i style={{ width: `${desktopStatus.percent ?? 0}%` }} /></div>
          )}
          <div className="mut" style={{ fontSize: 12.5 }}>
            {desktopStatus.message ?? `当前运行 Windows 桌面端 v${desktopStatus.version}。`}
          </div>
        </section>
      )}
      <section className="card col" style={{ gap: 10 }} aria-labelledby="settings-appearance">
        <div className="row w">
          <h2 id="settings-appearance" style={{ margin: 0, fontSize: 15 }}>外观与自定义颜色</h2>
          {overrideCount > 0 && <span className="bd info">已自定义 {overrideCount} 项</span>}
          <span className="sp" />
          <Link to="/cards" className="btn ghost sm" style={{ textDecoration: 'none' }}>
            <Icon name="cards" small />卡片管理与工坊 →
          </Link>
        </div>

        <div className="row w" style={{ gap: 6 }}>
          {THEME_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`pill-tag${theme === preset.id ? ' on' : ''}`}
              onClick={() => {
                setThemeError('');
                onSelectTheme(preset.id);
              }}
            >
              <Icon name="palette" small />
              <span>{preset.label}</span>
            </button>
          ))}
        </div>

        <details className="fold" open={paletteOpen} onToggle={(e) => setPaletteOpen(e.currentTarget.open)}>
          <summary>
            <span>🎨 调色盘与圆角自定义（实时预览 · 全端同步）</span>
            <span className="sp" />
            <span className="mut" style={{ fontSize: 12 }}>{paletteOpen ? '收起' : '展开调色'}</span>
          </summary>
          <div className="col" style={{ marginTop: 10, gap: 10 }}>
            <div className="row w" style={{ gap: 6 }}>
              <span className="mut" style={{ fontSize: 12 }}>灵感色板：</span>
              {UI_COLOR_SWATCHES.map((swatch) => (
                <button
                  key={swatch.name}
                  type="button"
                  className="pill-tag"
                  onClick={() => previewDraft({
                    base_preset: swatch.base_preset,
                    colors: swatch.colors,
                    radius: swatch.radius ?? null,
                  })}
                >
                  <span className="color-dot" style={{ background: swatch.colors.accent }} />
                  <span>{swatch.name}</span>
                </button>
              ))}
            </div>

            <div className="color-grid">
              {UI_COLOR_FIELDS.map((field) => {
                const currentHex = effectiveColors[field.key];
                const isCustom = Boolean(draftTheme.colors[field.key]);
                return (
                  <div className="color-item" key={field.key}>
                    <input
                      type="color"
                      aria-label={`选择${field.label}`}
                      value={currentHex}
                      onChange={(e) => updateDraftColor(field.key, e.target.value)}
                    />
                    <div className="sp" style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 600 }}>{field.label}</div>
                      <div className="mut mono" style={{ fontSize: 11 }}>
                        {currentHex}{isCustom ? ' · 已改' : ''}
                      </div>
                    </div>
                    {isCustom && (
                      <button
                        type="button"
                        className="btn ghost xs"
                        title={`还原${field.label}`}
                        onClick={() => clearDraftColor(field.key)}
                      >
                        还原
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="row w" style={{ gap: 10 }}>
              <label className="row" style={{ flex: 1, minWidth: 220, gap: 8, fontSize: 12.5 }}>
                <span className="soft" style={{ whiteSpace: 'nowrap' }}>
                  全局圆角：{draftTheme.radius === null ? '端默认（桌面3 / 手机8）' : `${draftTheme.radius} px`}
                </span>
                <input
                  type="range"
                  min={0}
                  max={16}
                  step={1}
                  aria-label="全局圆角大小"
                  value={draftTheme.radius ?? (theme === 'warm-light' ? 8 : 3)}
                  onChange={(e) => previewDraft({ ...draftTheme, radius: Number(e.target.value) })}
                />
              </label>
              {draftTheme.radius !== null && (
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => previewDraft({ ...draftTheme, radius: null })}
                >
                  恢复默认圆角
                </button>
              )}
            </div>

            {themeError && <div className="bar r" role="alert">{themeError}</div>}
            {themeNotice && <div className="bar b" role="status">{themeNotice}</div>}

            <div className="row w" style={{ gap: 8 }}>
              <button type="button" className="btn sm" disabled={!online || savingTheme} onClick={() => void saveCustomTheme()}>
                {savingTheme ? '正在保存…' : '保存并全端同步'}
              </button>
              <button type="button" className="btn ghost sm" disabled={!online || savingTheme} onClick={() => void resetCustomTheme()}>
                恢复预设默认
              </button>
              {lastThemeSeq && (
                <button type="button" className="btn ghost sm" disabled={!online || savingTheme} onClick={() => void undoLastTheme()}>
                  撤销上次改色
                </button>
              )}
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void navigate('/ai')}
              >
                <Icon name="ai" small />让 AI 帮我调色 →
              </button>
            </div>
            <div className="mut" style={{ fontSize: 11.5 }}>
              提示：在 AI 面板直接对它说「帮我把界面改成护眼暗绿」或「按钮改成橙色，字更亮一点」，AI 会直接改色并实时生效，不满意可随时撤销。
              默认底色来源：{THEME_PRESET_COLORS[draftTheme.base_preset].bg}。
            </div>
          </div>
        </details>

        <div className="row w" style={{ paddingTop: 6, borderTop: '1px dashed var(--line)' }}>
          <span className="soft" style={{ fontSize: 13 }}>首页卡片顺序与隐藏状态</span>
          <span className="sp" />
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              resetHomeLayout([]);
              setLayoutNotice('首页默认卡片布局已重置，返回首页后生效。');
            }}
          >
            恢复首页默认布局
          </button>
        </div>
        {layoutNotice && <div className="bar b" role="status">{layoutNotice}</div>}
      </section>

      <details
        className="fold"
        open={modelsOpen}
        onToggle={(e) => setModelsOpen(e.currentTarget.open)}
      >
        <summary>
          <span>AI 模型来源与预算</span>
          <span className="sp" />
          <span className="mut mono" style={{ fontSize: 12 }}>
            {budget ? `$${budget.month_cost.toFixed(2)} / $${budget.monthly_limit}` : `${profiles.length} 个来源`}
          </span>
        </summary>
        <div className="col" style={{ marginTop: 10 }}>
          {!online && <div className="bar y" role="status">离线只读模式下不可修改模型来源。</div>}
          {modelsOpen && (
            <ModelProfilesManager
              request={request}
              profiles={profiles}
              secretConfigured={secretConfigured}
              online={online}
              busy={false}
              onChanged={async () => { await loadModelData(); }}
            />
          )}
        </div>
      </details>

      <details
        className="fold"
        onToggle={(e) => { if (e.currentTarget.open) setConnectorsMounted(true); }}
      >
        <summary>
          <span>连接器（GitHub 只读仓库）</span>
          <span className="sp" />
          <span className="mut" style={{ fontSize: 12 }}>展开配置</span>
        </summary>
        <div style={{ marginTop: 10 }}>
          {connectorsMounted && <ConnectorPage request={request} />}
        </div>
      </details>

      <details
        className="fold"
        onToggle={(e) => { if (e.currentTarget.open) setDevicesMounted(true); }}
      >
        <summary>
          <span>已登录设备与本机运行时</span>
          <span className="sp" />
          <span className="mut" style={{ fontSize: 12 }}>展开管理</span>
        </summary>
        <div style={{ marginTop: 10 }}>
          {devicesMounted && <DevicePage request={request} />}
        </div>
      </details>

      <details className="fold">
        <summary>
          <span>同步状态与离线缓存</span>
          <span className="sp" />
          <span className="mut mono" style={{ fontSize: 12 }}>#{sync.lastSuccessAt ? sync.cursor : '0'}</span>
        </summary>
        <div style={{ marginTop: 10 }}>
          <p className="mut" style={{ margin: '0 0 10px', fontSize: 12.5 }}>
            打开笔记页时会自动接收更新，也可以在笔记页点「同步笔记」手动获取更新。
          </p>
          <SyncStatusView sync={sync} />
        </div>
      </details>

      <div className="row">
        <button type="button" className="btn d" disabled={loggingOut || offline} onClick={() => void handleLogout()}>
          {loggingOut ? '正在退出…' : '退出当前设备登录'}
        </button>
        {offline && <span className="mut" style={{ fontSize: 12 }}>离线只读模式下暂不可在线吊销会话</span>}
      </div>
    </div>
  );
}
