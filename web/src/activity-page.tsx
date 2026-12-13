import { useCallback, useEffect, useState } from 'react';
import { approvalListSchema, auditActorSchema, auditResponseSchema } from '@selfhub/shared';
import { triggerShellStatusRefresh } from './app';
import { PageCardSlot, PageSectionBox } from './card-engine';
import { Icon } from './icons';
import { readPageSections, savePageSections, useGlobalLayoutEdit, type PageSectionPref } from './layout-prefs';
import { isOnline } from './platform';
import { jsonPost, useOnline, type ApiRequest } from './task-page';
import { triggerThemeRefresh } from './theme-preset';

type Activity = ReturnType<typeof auditResponseSchema.parse>['data']['events'][number];
type Approval = ReturnType<typeof approvalListSchema.parse>['data'][number];
const actors: Record<string, string> = { user: '人', ai: 'AI', connector: '连接器', scheduler: '定时任务', runtime: '运行时' };
const serviceStatusLabels = { down: '服务故障', recovered: '服务恢复' };
const kindLabels: Record<string, string> = {
  'workspace.executed': '运行只读命令',
  'workspace.verified': '运行受控验证命令',
  'workspace.batch_restored': '批量恢复工作区快照',
  'run.created': '发起编码运行',
  'run.checkpointed': '保存运行检查点',
  'run.completed': '编码运行完成',
  'run.aborted': '中断编码运行',
  'run.limit_reached': '触及运行安全上限',
  'run.failed': '编码运行失败',
  'model.profile_created': '新增模型来源',
  'model.profile_updated': '更新模型来源',
  'model.profile_deleted': '删除模型来源',
  'model.undone': '撤销模型来源改动',
  'card.created': '创建自定义卡片',
  'card.updated': '更新自定义卡片',
  'card.deleted': '删除自定义卡片',
  'card.undone': '撤销自定义卡片改动',
  'card_template.created': '创建卡片模板',
  'card_template.updated': '更新卡片模板',
  'card_template.deleted': '删除卡片模板',
  'card_template.undone': '撤销卡片模板改动',
  'service.renamed': '重命名服务',
  'service.undone': '撤销服务改动',
  'ui_theme.updated': '调整外观配色',
  'ui_theme.reset': '重置外观配色',
  'ui_theme.undone': '撤销外观配色改动',
};

export function ActivityPage({ request }: { request: ApiRequest }) {
  const [actor, setActor] = useState('');
  const [filters, setFilters] = useState({ kind: '', subjectId: '' });
  const [events, setEvents] = useState<Activity[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingLayout, setEditingLayout] = useState(false);
  useGlobalLayoutEdit(editingLayout, setEditingLayout);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sections, setSections] = useState<PageSectionPref[]>(() => readPageSections('activity'));
  const online = useOnline();
  const eventQuery = useCallback(() => new URLSearchParams({
    ...(actor && { actor }), ...(filters.kind && { kind: filters.kind }),
    ...(filters.subjectId && { subject_id: filters.subjectId }),
  }), [actor, filters]);

  const loadEvents = useCallback(async (signal?: AbortSignal) => {
    const params = eventQuery();
    const response = await request('/api/activity?' + params, { signal });
    const result = auditResponseSchema.parse(await response.json()).data;
    if (!signal?.aborted) { setEvents(result.events); setCursor(result.next_before); }
  }, [eventQuery, request]);
  const loadApprovals = useCallback(async (signal?: AbortSignal) => {
    const response = await request('/api/approvals', { signal });
    const result = approvalListSchema.parse(await response.json()).data;
    if (!signal?.aborted) setApprovals(result);
  }, [request]);

  useEffect(() => {
    setEvents([]);
    setCursor(null);
    setError('');
    const controller = new AbortController();
    void loadEvents(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('活动日志读取失败。');
    });
    return () => controller.abort();
  }, [loadEvents]);

  useEffect(() => {
    const controller = new AbortController();
    void loadApprovals(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('审批列表读取失败。');
    });
    return () => controller.abort();
  }, [loadApprovals]);

  async function more() {
    if (busy || !cursor || !isOnline()) return;
    setBusy(true);
    try {
      const params = eventQuery();
      params.set('before', cursor);
      const response = await request('/api/activity?' + params);
      const result = auditResponseSchema.parse(await response.json()).data;
      setEvents((current) => [...current, ...result.events]);
      setCursor(result.next_before);
    } catch { setError('下一页读取失败。'); }
    finally { setBusy(false); }
  }

  async function act(url: string) {
    if (!isOnline() || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await request(url, jsonPost());
      if (!response.ok) {
        const result = await response.json() as { error?: { message?: string } };
        setError(result.error?.message ?? '操作失败。');
      }
      await Promise.all([loadEvents(), loadApprovals()]);
      triggerShellStatusRefresh();
      if (url.includes('/undo') || url.includes('/approve')) triggerThemeRefresh();
    } catch { setError('操作或刷新失败，请重新打开活动日志核对。'); }
    finally { setBusy(false); }
  }

  const actorBadgeClass = (value: string) => value === 'ai' ? 'info' : value === 'user' ? 'ok' : value === 'scheduler' ? 'warn' : '';

  function updateSections(updater: (current: PageSectionPref[]) => PageSectionPref[]) {
    setSections((current) => {
      const next = updater(current);
      savePageSections('activity', next);
      return next;
    });
  }

  function moveSection(id: string, dir: -1 | 1) {
    updateSections((current) => {
      const i = current.findIndex((s) => s.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= current.length) return current;
      const copy = [...current];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });
  }

  const sectionContent: Record<string, JSX.Element> = {
    act_filter: (
      <div className="card col" style={{ gap: 10 }}>
        <header className="workspace-heading row w">
          <h2 style={{ margin: 0, fontSize: 16 }} className="sp">活动日志与审批</h2>
          <div className="seg desk-only" role="group" aria-label="参与者筛选">
            <button type="button" className={actor === '' ? 'on' : ''} disabled={Boolean(busy)} onClick={() => setActor('')}>全部</button>
            {auditActorSchema.options.map((value) => (
              <button key={value} type="button" className={actor === value ? 'on' : ''} disabled={Boolean(busy)}
                onClick={() => setActor(value)}>{actors[value]}</button>
            ))}
          </div>
          <select className="desk-only" aria-label="操作者" style={{ width: 'auto', padding: '4px 10px', fontSize: 13 }} value={actor} disabled={Boolean(busy)}
            onChange={(event) => setActor(event.target.value)}>
            <option value="">全部</option>
            {auditActorSchema.options.map((value) => <option key={value} value={value}>{actors[value]}</option>)}
          </select>
          <button
            type="button"
            className="btn ghost sm mobile-only"
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((v) => !v)}
          >
            {filterOpen ? '收起筛选 ▴' : '筛选条件 ▾'}
          </button>
        </header>
        <div className={`col act-filter-body${filterOpen ? '' : ' mob-collapsed'}`} style={{ gap: 10 }}>
          <div className="seg mobile-only" role="group" aria-label="参与者筛选">
            <button type="button" className={actor === '' ? 'on' : ''} disabled={Boolean(busy)} onClick={() => setActor('')}>全部</button>
            {auditActorSchema.options.map((value) => (
              <button key={value} type="button" className={actor === value ? 'on' : ''} disabled={Boolean(busy)}
                onClick={() => setActor(value)}>{actors[value]}</button>
            ))}
          </div>
          <form className="row w" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            setFilters({ kind: String(data.get('kind') ?? '').trim(), subjectId: String(data.get('subjectId') ?? '').trim() });
          }}>
            <input name="kind" aria-label="事件类型" placeholder="事件类型（如 workspace.written）" maxLength={100} style={{ flex: 1, minWidth: 160 }} />
            <input name="subjectId" aria-label="主体编号" placeholder="主体编号" maxLength={128} style={{ flex: 1, minWidth: 160 }} />
            <button type="submit" className="btn ghost sm" disabled={!online || Boolean(busy)}>筛选活动</button>
          </form>
        </div>
      </div>
    ),
    act_approvals: (
      <section className="col" style={{ gap: 8 }} aria-label="待处理审批">
        <div className="row">
          <h2 style={{ margin: 0, fontSize: 15 }}>⏳ 待处理审批</h2>
          <span className="big-n">{approvals.length}</span>
        </div>
        {approvals.length === 0 ? (
          <div className="card ok-t"><Icon name="check" />没有待审批的操作</div>
        ) : (
          <ul className="col" style={{ gap: 8 }}>
            {approvals.map((approval) => (
              <li className="apv hi" key={approval.id}>
                <div className="row w">
                  <span className={`bd ${actorBadgeClass(approval.actor)}`}>{actors[approval.actor] ?? approval.actor}</span>
                  <strong>{approval.action}</strong>
                  <span className="sp" />
                  <span className="mut" style={{ fontSize: 12 }}>
                    有效至 <time dateTime={approval.expires_at}>{new Date(approval.expires_at).toLocaleString()}</time>
                  </span>
                </div>
                <pre className="js">{JSON.stringify(approval.params, null, 2)}</pre>
                <div className="row">
                  <button type="button" className="btn ok sm" disabled={!online || Boolean(busy)}
                    onClick={() => void act('/api/approvals/' + approval.id + '/approve')}>批准</button>
                  <button type="button" className="btn d sm" disabled={!online || Boolean(busy)}
                    onClick={() => void act('/api/approvals/' + approval.id + '/reject')}>拒绝</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    ),
    act_timeline: (
      <div className="card col">
        <h2 style={{ margin: 0, fontSize: 15 }}>操作流水</h2>
        {!events.length && !error && <p className="mut" style={{ margin: 0 }}>暂无活动。</p>}
        <ul className="tl">
          {events.map((event) => (
            <li className="audit-row" key={event.seq}>
              <div className="sp" style={{ minWidth: 0 }}>
                <div className="row w" style={{ gap: 6 }}>
                  <span className={`bd ${actorBadgeClass(event.actor)}`}>{actors[event.actor] ?? event.actor}</span>
                  <span aria-hidden="true"> · </span>
                  <strong>
                    {event.service_status
                      ? serviceStatusLabels[event.service_status]
                      : kindLabels[event.kind] ? `${kindLabels[event.kind]}（${event.kind}）` : event.kind}
                  </strong>
                </div>
                <p className="soft" style={{ margin: '4px 0 2px' }}>{event.title ?? event.subject_id}</p>
                <small className="mut mono">
                  <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time> · #{event.seq}
                  {event.undoes_seq && ' · 撤销 #' + event.undoes_seq}
                </small>
              </div>
              <div>
                {event.undone ? <span className="bd ok">已撤销</span> : event.undoable
                  ? <button type="button" className="btn ghost sm" disabled={!online || Boolean(busy)}
                      onClick={() => void act('/api/events/' + event.seq + '/undo')}>撤销</button>
                  : <span className="mut" style={{ fontSize: 12 }}>不可撤销</span>}
              </div>
            </li>
          ))}
        </ul>
        {cursor && (
          <div>
            <button type="button" className="btn ghost sm" disabled={!online || Boolean(busy)} onClick={() => void more()}>加载更多</button>
          </div>
        )}
      </div>
    ),
  };

  return (
    <section className="workspace-page col">
      <PageCardSlot
        pageKey="activity"
        request={request}
        online={online}
        editing={editingLayout}
        onEditingChange={setEditingLayout}
      />
      {!online && <p className="bar y" role="status">离线，仅可查看。</p>}
      {error && <p role="alert" className="bar r">{error}</p>}
      {sections.map((sec, idx) => (
        <div key={sec.id} className={sec.id === 'act_approvals' ? 'sec-approvals' : undefined}>
          <PageSectionBox
            section={sec}
            index={idx}
            total={sections.length}
            editing={editingLayout}
            onMove={(dir) => moveSection(sec.id, dir)}
            onToggleHidden={() => updateSections((cur) => cur.map((x) => x.id === sec.id && !x.locked ? { ...x, hidden: !x.hidden } : x))}
          >
            {sectionContent[sec.id]}
          </PageSectionBox>
        </div>
      ))}
    </section>
  );
}
