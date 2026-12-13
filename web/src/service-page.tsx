import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  deviceListResponseSchema, runtimeListResponseSchema, serviceListDataSchema, serviceProbeResultSchema,
  serviceRegisterSchema, supportsServiceProbe, type Service, type ServiceProbeResult,
} from '@selfhub/shared';
import { triggerShellStatusRefresh } from './app';
import { PageCardSlot } from './card-engine';
import { confirmAction, isOnline, noteStorage, onNetworkChange } from './platform';

const cacheKey = 'selfhub.services.v1';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const probeError = {
  timeout: '探测超时', refused: '目标服务拒绝连接', dns: '无法解析目标主机',
  invalid: '地址不在允许的私网范围内，或目标连接无效', tls: 'TLS 连接或证书验证失败', http_error: 'HTTP 返回异常',
};

export function readServiceCache(): Service[] {
  try {
    const result = serviceListDataSchema.safeParse(JSON.parse(noteStorage()?.getItem(cacheKey) ?? 'null'));
    return result.success ? result.data.services : [];
  } catch { return []; }
}

export function clearServiceCache() {
  try { noteStorage()?.removeItem(cacheKey); } catch { /* Storage may be unavailable. */ }
}

function storeServices(services: Service[]) {
  try { noteStorage()?.setItem(cacheKey, JSON.stringify({ services })); } catch { /* Storage may be unavailable. */ }
}

type Request = (url: string, options?: RequestInit) => Promise<Response>;
type Runtimes = ReturnType<typeof runtimeListResponseSchema.parse>['data']['runtimes'];
type Devices = ReturnType<typeof deviceListResponseSchema.parse>['data'];

async function call(request: Request, name: string, input: object = {}, signal?: AbortSignal): Promise<unknown> {
  const response = await request('/api/actions/service.' + name, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal,
  });
  const result = await response.json() as { ok?: boolean; data?: unknown; error?: { message?: string } };
  if (!response.ok || !result.ok) throw new Error(result.error?.message ?? '服务操作失败');
  return result.data;
}

export function ServicePage({ request, cached }: { request: Request; cached: boolean }) {
  const [services, setServices] = useState(readServiceCache);
  const [online, setOnline] = useState(isOnline);
  const [runtimes, setRuntimes] = useState<Runtimes>([]);
  const [devices, setDevices] = useState<Devices>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [inlineEdit, setInlineEdit] = useState<{ id: string; title: string }>();
  const [unsaved, setUnsaved] = useState<Record<string, ServiceProbeResult | undefined>>({});
  const enabled = online && !cached;
  const localRuntimes = runtimes.filter((runtime) => runtime.online && runtime.deviceId === devices?.currentDeviceId);

  const list = useCallback(async (signal?: AbortSignal) => {
    const data = serviceListDataSchema.parse(await call(request, 'list', {}, signal));
    if (signal?.aborted) return;
    setServices(data.services);
    storeServices(data.services);
  }, [request]);

  const loadRuntimes = useCallback(async (signal?: AbortSignal) => {
    const [runtimeResponse, deviceResponse] = await Promise.all([
      request('/api/runtimes', { signal }), request('/api/devices', { signal }),
    ]);
    const runtimesData = runtimeListResponseSchema.parse(await runtimeResponse.json()).data.runtimes;
    const devicesData = deviceListResponseSchema.parse(await deviceResponse.json()).data;
    if (signal?.aborted) return;
    setRuntimes(runtimesData);
    setDevices(devicesData);
  }, [request]);

  useEffect(() => onNetworkChange(() => setOnline(true), () => setOnline(false)), []);
  useEffect(() => {
    if (!enabled || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        await Promise.allSettled([
          list(signal).catch(() => { if (!signal.aborted) setError('服务列表读取失败。'); }),
          loadRuntimes(signal).catch(() => {
            if (signal.aborted) return;
            setRuntimes([]);
            setError('运行时列表读取失败。');
          }),
        ]);
      } finally {
        refreshing = false;
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [busy, enabled, list, loadRuntimes]);

  async function run(key: string, operation: () => Promise<void>) {
    if (!enabled || !isOnline() || busy) return;
    setBusy(key);
    setError('');
    try { await operation(); }
    catch (err) { setError(err instanceof Error ? err.message : '服务操作失败'); }
    finally { setBusy(''); }
  }

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const input = serviceRegisterSchema.safeParse({
      title: data.get('title'), endpoint: data.get('endpoint'), runtime_id: data.get('runtime_id'),
      tags: String(data.get('tags') ?? '').split(',').map((tag) => tag.trim()).filter(Boolean),
    });
    if (!input.success) {
      setError('请填写名称、无凭据的 HTTP 或 HTTPS 地址和本机在线运行时，标签用逗号分隔。');
      return;
    }
    void run('register', async () => {
      await call(request, 'register', input.data);
      form.reset();
      await list();
      triggerShellStatusRefresh();
    });
  }

  function probe(service: Service) {
    void run(service.id, async () => {
      const result = serviceProbeResultSchema.parse(await call(request, 'probe', { service_id: service.id }));
      setUnsaved((current) => ({ ...current, [service.id]: result }));
      try {
        await call(request, 'record', {
          service_id: service.id, base_version: service.version, checked_at: new Date().toISOString(), result,
        });
      } catch {
        setError('探测成功但未保存。下面显示本次探测结果。');
        return;
      }
      setUnsaved((current) => ({ ...current, [service.id]: undefined }));
      await list().catch(() => setError('探测结果已保存，刷新列表失败。'));
      triggerShellStatusRefresh();
    });
  }

  function remove(service: Service) {
    if (!enabled || !isOnline() || busy || !confirmAction('移除此服务登记？可在活动日志撤销。')) return;
    void run(service.id, async () => {
      await call(request, 'remove', { service_id: service.id, base_version: service.version });
      await list();
      triggerShellStatusRefresh();
    });
  }

  function setAutomatic(service: Service, autoProbe: boolean) {
    void run(service.id, async () => {
      await call(request, 'set_auto_probe', {
        service_id: service.id, base_version: service.version, auto_probe: autoProbe,
      });
      await list();
    });
  }

  function commitRename(service: Service) {
    if (!inlineEdit || inlineEdit.id !== service.id) return;
    const trimmed = inlineEdit.title.trim();
    setInlineEdit(undefined);
    if (!trimmed || trimmed === service.title) return;
    void run(service.id, async () => {
      await call(request, 'rename', {
        service_id: service.id, base_version: service.version, title: trimmed,
      });
      await list();
    });
  }

  function runtimeLabel(runtimeId: string) {
    const runtime = runtimes.find((row) => row.id === runtimeId);
    const name = devices?.devices.find((device) => device.id === runtime?.deviceId)?.name;
    return name ? name + ' · ' + (runtime?.version ?? '版本未知') : runtimeId;
  }

  return (
    <section className="workspace-page col" aria-busy={Boolean(busy)}>
      <PageCardSlot pageKey="services" request={request} online={enabled} />
      <header className="row w">
        <h2 style={{ margin: 0, fontSize: 16 }} className="sp">本机服务监控（{services.length}）</h2>
        <button type="button" className="btn sm" disabled={!enabled || Boolean(busy)} onClick={() => void run('refresh', async () => {
          await Promise.all([list(), loadRuntimes()]);
          triggerShellStatusRefresh();
        })}>刷新列表</button>
      </header>

      {!enabled && <p className="bar y" role="status">离线，仅显示已缓存的服务。</p>}
      {error && <p className="bar r" role="alert">{error}</p>}

      <details className="card">
        <summary>＋ 登记新服务</summary>
        <form className="col" style={{ marginTop: 10 }} onSubmit={register}>
          <div className="g2">
            <label className="f" htmlFor="service-title">
              名称
              <input id="service-title" name="title" maxLength={200} required disabled={!enabled} />
            </label>
            <label className="f" htmlFor="service-endpoint">
              地址
              <input id="service-endpoint" name="endpoint" type="url" maxLength={2048} required disabled={!enabled} />
            </label>
          </div>
          <div className="g2">
            <label className="f" htmlFor="service-runtime">
              本机在线运行时
              <select id="service-runtime" name="runtime_id" required disabled={!enabled || localRuntimes.length === 0}>
                {localRuntimes.length ? localRuntimes.map((runtime) =>
                  <option key={runtime.id} value={runtime.id}>{runtimeLabel(runtime.id)}</option>) : <option value="">没有本机在线运行时</option>}
              </select>
            </label>
            <label className="f" htmlFor="service-tags">
              标签（逗号分隔，选填）
              <input id="service-tags" name="tags" disabled={!enabled} />
            </label>
          </div>
          <div>
            <button type="submit" className="btn" disabled={!enabled || Boolean(busy) || localRuntimes.length === 0}>登记服务</button>
          </div>
        </form>
      </details>

      <ul className="g3" aria-label="服务列表">
        {services.map((service) => {
          const latest = unsaved[service.id];
          const runtime = runtimes.find((row) => row.id === service.via_runtime);
          const available = enabled && runtime?.online && supportsServiceProbe(runtime.version ?? undefined);
          let health = '未知';
          if (available && !service.probe_unavailable) {
            if (!service.last_checked_at) health = '未探测';
            else health = service.last_error ? '异常' : '在线';
          }
          const dotClass = health === '在线' ? '' : health === '异常' ? 'er' : 'off';
          const badgeClass = health === '在线' ? 'ok' : health === '异常' ? 'bad' : '';

          return (
            <li key={service.id} className="card col" style={{ gap: 8 }}>
              <div className="row">
                <span className={`dot ${dotClass}`} />
                {inlineEdit?.id === service.id && enabled && !busy ? (
                  <input
                    className="inline-edit sp"
                    aria-label="编辑服务名称"
                    value={inlineEdit.title}
                    autoFocus
                    maxLength={200}
                    onChange={(e) => setInlineEdit({ id: service.id, title: e.target.value })}
                    onBlur={() => commitRename(service)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.currentTarget.blur();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setInlineEdit(undefined);
                      }
                    }}
                  />
                ) : (
                  <strong
                    className={`sp${enabled && !busy ? ' inline-click' : ''}`}
                    onClick={() => { if (enabled && !busy) setInlineEdit({ id: service.id, title: service.title }); }}
                  >
                    {service.title}
                  </strong>
                )}
                <span className={`bd ${badgeClass}`} role="status">
                  {health}{health === '在线' && service.last_latency_ms !== null ? ` · ${service.last_latency_ms} ms` : ''}
                </span>
              </div>
              <div className="mut mono" style={{ overflowWrap: 'anywhere', fontSize: 12 }}>{service.endpoint}</div>
              <div className="mut" style={{ fontSize: 12 }}>
                运行时：{runtimeLabel(service.via_runtime)}{enabled && runtime && !runtime.online ? '（离线）' : ''}
              </div>
              {service.tags.length > 0 && <div className="row w">{service.tags.map((t) => <span className="bd" key={t}>{t}</span>)}</div>}
              {!service.auto_probe && service.alert_opened_at && <div className="bar y">自动告警已暂停</div>}
              {service.alert_opened_at && (
                <div className="bar r" role="status">
                  <div>
                    故障始于 <time dateTime={service.alert_opened_at}>{dateFormat.format(new Date(service.alert_opened_at))}</time>
                    {service.alert_last_error && ' · ' + probeError[service.alert_last_error]}
                  </div>
                </div>
              )}
              {service.alert_last_recovered_at && (
                <div className="mut" style={{ fontSize: 12 }} role="status">
                  最近自动恢复 <time dateTime={service.alert_last_recovered_at}>{dateFormat.format(new Date(service.alert_last_recovered_at))}</time>
                </div>
              )}
              {service.last_checked_at && (
                <div className="mut" style={{ fontSize: 12 }}>
                  最近探测 <time dateTime={service.last_checked_at}>{dateFormat.format(new Date(service.last_checked_at))}</time>
                  {service.last_status !== null && ' · HTTP ' + service.last_status}
                  {service.last_error && ' · ' + probeError[service.last_error]}
                </div>
              )}
              {latest && (
                <div className="bar b" role="status">
                  本次手动探测未保存
                  {latest.http_status !== null && ' · HTTP ' + latest.http_status}
                  {' · ' + latest.latency_ms + ' ms'}
                  {latest.error_code && ' · ' + probeError[latest.error_code]}
                </div>
              )}
              <div className="row w" style={{ marginTop: 'auto', paddingTop: 4 }}>
                <label className="row soft" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input type="checkbox" checked={service.auto_probe} disabled={!enabled || Boolean(busy)}
                    onChange={(event) => setAutomatic(service, event.currentTarget.checked)} />
                  <span>自动探测</span>
                </label>
                <span className="sp" />
                <button type="button" className="btn ghost sm" disabled={!enabled || Boolean(busy)} onClick={() => probe(service)}>立即探测</button>
                <button type="button" className="btn d sm" disabled={!enabled || Boolean(busy)} onClick={() => remove(service)}>移除</button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
