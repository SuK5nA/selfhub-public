import { useCallback, useEffect, useState } from 'react';
import { deviceListResponseSchema, runtimeListResponseSchema, type DeviceList } from '@selfhub/shared';
import { isOnline, onNetworkChange, onPageVisible } from './platform';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const platformNames = new Map([['android', 'Android'], ['desktop', '桌面客户端'], ['web', '网页']]);

function RuntimeCard({ deviceId, request }: { deviceId: string; request: Parameters<typeof DevicePage>[0]['request'] }) {
  type Runtimes = ReturnType<typeof runtimeListResponseSchema.parse>['data']['runtimes'];
  const [runtimes, setRuntimes] = useState<Runtimes>();
  const [status, setStatus] = useState<'loading' | 'available' | 'offline' | 'unavailable'>('loading');

  useEffect(() => {
    const lifetime = new AbortController();
    let fetching = false;
    async function update() {
      if (lifetime.signal.aborted) return;
      if (!isOnline()) { setStatus('offline'); return; }
      if (fetching) return;
      fetching = true;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]);
        const response = await request('/api/runtimes', { signal });
        if (!response.ok) throw new Error('Runtime list unavailable');
        const data = runtimeListResponseSchema.parse(await response.json()).data;
        if (lifetime.signal.aborted) return;
        setRuntimes(data.runtimes.filter((runtime) => runtime.deviceId === deviceId));
        setStatus(isOnline() ? 'available' : 'offline');
      } catch {
        if (!lifetime.signal.aborted) setStatus(isOnline() ? 'unavailable' : 'offline');
      } finally {
        fetching = false;
      }
    }
    const refresh = () => { void update(); };
    const stopNetwork = onNetworkChange(refresh, refresh);
    const stopVisibility = onPageVisible(refresh);
    const timer = globalThis.setInterval(refresh, 5_000);
    refresh();
    return () => {
      lifetime.abort();
      globalThis.clearInterval(timer);
      stopNetwork();
      stopVisibility();
    };
  }, [deviceId, request]);

  return (
    <section className="card col" aria-labelledby="desktop-runtime-heading">
      <h2 id="desktop-runtime-heading" style={{ margin: 0, fontSize: 15 }}>桌面运行时</h2>
      {status === 'loading' && <p className="mut" role="status">正在查询运行时…</p>}
      {status === 'offline' && <p className="mut" role="status">设备离线，暂时无法查询实时状态。</p>}
      {status === 'unavailable' && <p className="mut" role="status">暂时无法查询运行时状态。</p>}
      {status === 'available' && !runtimes?.length && <p className="mut">当前设备尚未登记运行时。</p>}
      {runtimes?.map((runtime) => (
        <div className="stats" key={runtime.id} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
          <div><span className="mut">状态</span><b>{status === 'available' ? (runtime.online ? '在线' : '离线') : '未知'}</b></div>
          <div><span className="mut">最后心跳</span><b>{runtime.lastSeenAt
            ? <time dateTime={runtime.lastSeenAt}>{dateFormat.format(new Date(runtime.lastSeenAt))}</time> : '尚未连接'}</b></div>
          <div><span className="mut">版本</span><b>{runtime.version ?? '未记录'}</b></div>
          <div><span className="mut">能力</span><b style={{ fontSize: 13 }}>{runtime.capabilities.join('、') || '无'}</b></div>
        </div>
      ))}
    </section>
  );
}

export function DevicePage({ request }: { request: (url: string, options?: RequestInit) => Promise<Response> }) {
  const [list, setList] = useState<DeviceList>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirmId, setConfirmId] = useState<string>();

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await request('/api/devices', { signal });
    if (!response.ok) throw new Error('设备列表加载失败，请重试。');
    const data = deviceListResponseSchema.parse(await response.json()).data;
    if (!signal?.aborted) setList(data);
  }, [request]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    load(signal)
      .catch(() => { if (!signal.aborted) setError('设备列表加载失败，请重试。'); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [load]);

  async function updateList(deviceId?: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (deviceId) {
        const response = await request('/api/actions/device.revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId }),
        });
        if (!response.ok) throw new Error('设备吊销失败，请重试。');
        setConfirmId(undefined);
      }
      await load();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '操作失败，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="workspace-page col" style={{ gap: 14 }} aria-busy={busy}>
      <header className="row w">
        <h1 style={{ margin: 0, fontSize: 18 }} className="sp">设备管理</h1>
        <button type="button" className="sm" disabled={busy} onClick={() => void updateList()}>刷新列表</button>
      </header>
      {error && <p className="bar r" role="alert">{error}</p>}
      {list && (
        <>
          <div className="bar b">吊销后设备无法续期，当前访问凭证最多还可用 15 分钟。</div>
          {list.devices.length === 0 && <p className="mut">暂无设备。</p>}
          <ul className="col" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {list.devices.map((device) => {
              const isCurrent = device.id === list.currentDeviceId;
              return (
                <li className="card row w" key={device.id}>
                  <span style={{ fontSize: 24 }} aria-hidden="true">{device.platform === 'android' ? '📱' : '🖥'}</span>
                  <div className="sp" style={{ minWidth: 0 }}>
                    <div className="row w">
                      <strong>{device.name}</strong>
                      {isCurrent && <span className="tag g">当前设备</span>}
                    </div>
                    <div className="mut">
                      {platformNames.get(device.platform) ?? device.platform} · 最后活跃{' '}
                      <time dateTime={device.lastSeenAt}>{dateFormat.format(new Date(device.lastSeenAt))}</time>
                    </div>
                  </div>
                  <div className="row">
                    {device.refreshRevoked ? (
                      <span className="tag">已退出或吊销</span>
                    ) : !isCurrent && (
                      confirmId === device.id ? (
                        <>
                          <button type="button" className="sm" disabled={busy} onClick={() => setConfirmId(undefined)}>取消</button>
                          <button type="button" className="d sm" disabled={busy}
                            onClick={() => void updateList(device.id)}>确认吊销</button>
                        </>
                      ) : (
                        <button type="button" className="d sm" disabled={busy} aria-label={'吊销 ' + device.name}
                          onClick={() => setConfirmId(device.id)}>吊销</button>
                      )
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <RuntimeCard key={list.currentDeviceId} deviceId={list.currentDeviceId} request={request} />
        </>
      )}
    </section>
  );
}
