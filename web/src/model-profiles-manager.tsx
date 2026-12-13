import { useState, type FormEvent } from 'react';
import type { ModelProfileSummary, ThinkingLevel } from '@selfhub/shared';
import { confirmAction } from './platform';
import { jsonPost, type ApiRequest } from './task-page';

const thinkingLabels: Record<ThinkingLevel, string> = {
  off: '关闭思考',
  low: '低档思考',
  medium: '中档思考',
  high: '高档思考',
};

export function ModelProfilesManager({
  request,
  profiles,
  secretConfigured,
  online,
  busy,
  onChanged,
  onClose,
}: {
  request: ApiRequest;
  profiles: ModelProfileSummary[];
  secretConfigured: boolean;
  online: boolean;
  busy: boolean;
  onChanged: (selectedId?: string) => Promise<void>;
  onClose?: () => void;
}) {
  const [editing, setEditing] = useState<ModelProfileSummary | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || saving) return;
    const fields = new FormData(event.currentTarget);
    const title = String(fields.get('title') ?? '').trim();
    const base_url = String(fields.get('base_url') ?? '').trim();
    const api_key = String(fields.get('api_key') ?? '').trim();
    const model_name = String(fields.get('model_name') ?? '').trim();
    const fallbackRaw = String(fields.get('fallback_model') ?? '').trim();
    const max_context_tokens = Number(fields.get('max_context_tokens'));
    const max_output_tokens = Number(fields.get('max_output_tokens'));
    const thinking_level = String(fields.get('thinking_level') ?? 'off') as ThinkingLevel;
    const inRateRaw = String(fields.get('input_cost_per_million') ?? '').trim();
    const outRateRaw = String(fields.get('output_cost_per_million') ?? '').trim();
    const is_default = fields.get('is_default') === 'on';

    const payload: Record<string, unknown> = {
      title,
      base_url,
      model_name,
      fallback_model: fallbackRaw || null,
      max_context_tokens,
      max_output_tokens,
      thinking_level,
      input_cost_per_million: inRateRaw ? Number(inRateRaw) : null,
      output_cost_per_million: outRateRaw ? Number(outRateRaw) : null,
      is_default,
    };

    const isNew = editing === 'new';
    if (isNew) {
      payload.api_key = api_key;
    } else if (editing) {
      payload.id = editing.id;
      payload.base_version = editing.version;
      if (api_key) payload.api_key = api_key;
    }

    setSaving(true);
    setError('');
    try {
      const response = await request(
        `/api/actions/model.profile_${isNew ? 'create' : 'update'}`,
        jsonPost(payload),
      );
      const body = await response.json() as {
        ok?: boolean;
        data?: { id?: string };
        error?: { message?: string; issues?: Array<{ message?: string }> };
      };
      if (!response.ok || !body.ok) {
        const issueMsg = body.error?.issues?.[0]?.message;
        throw new Error(issueMsg || body.error?.message || '保存模型来源失败');
      }
      setEditing(null);
      await onChanged(body.data?.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存模型来源失败');
    } finally {
      setSaving(false);
    }
  }

  async function remove(profile: ModelProfileSummary) {
    if (!online || saving || profile.source_kind !== 'custom') return;
    if (!confirmAction(`删除模型来源「${profile.title}」？可在活动日志撤销。`)) return;
    setSaving(true);
    setError('');
    try {
      const response = await request(
        '/api/actions/model.profile_delete',
        jsonPost({ id: profile.id, base_version: profile.version }),
      );
      const body = await response.json() as { ok?: boolean; error?: { message?: string } };
      if (!response.ok || !body.ok) throw new Error(body.error?.message ?? '删除模型来源失败');
      await onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '删除模型来源失败');
    } finally {
      setSaving(false);
    }
  }

  const editObj = editing && editing !== 'new' ? editing : undefined;

  return (
    <section className="card col ai-profiles-panel" style={{ gap: 10, background: 'var(--panel3)' }} aria-label="模型来源管理">
      <div className="row w">
        <strong style={{ fontSize: 14 }}>模型来源管理</strong>
        <span className="sp" />
        <button
          type="button"
          className="btn sm"
          disabled={!online || busy || saving || !secretConfigured}
          onClick={() => { setError(''); setEditing(editing === 'new' ? null : 'new'); }}
        >
          {editing === 'new' ? '收起表单' : '＋ 新增模型来源'}
        </button>
        {onClose && <button type="button" className="btn ghost sm" onClick={onClose}>关闭</button>}
      </div>

      {!secretConfigured && (
        <div className="bar y" role="status">
          服务端尚未配置 <code>MODEL_SECRET_KEY</code>（至少 16 位），暂不支持新增或保存自定义加密密钥，当前仅可使用环境变量默认模型。
        </div>
      )}
      {error && <div className="bar r" role="alert">{error}</div>}

      {editing && (
        <form className="card col" style={{ gap: 10, padding: 12, background: 'var(--panel)' }} onSubmit={(e) => void save(e)}>
          <strong>{editObj ? `编辑模型来源：${editObj.title}` : '新增自定义模型来源'}</strong>
          <div className="row w">
            <label className="f" style={{ flex: 1, minWidth: 160 }}>
              显示名称
              <input name="title" required maxLength={100} defaultValue={editObj?.title ?? ''} placeholder="如：DeepSeek / 自建网关" />
            </label>
            <label className="f" style={{ flex: 2, minWidth: 220 }}>
              API 根地址（URL）
              <input name="base_url" type="url" required maxLength={500} defaultValue={editObj?.base_url ?? ''} placeholder="https://api.example.com/v1" />
            </label>
          </div>
          <div className="row w">
            <label className="f" style={{ flex: 1, minWidth: 180 }}>
              API Key{editObj ? `（留空保持 ${editObj.key_hint}）` : ''}
              <input name="api_key" type="password" required={!editObj} maxLength={500} autoComplete="off" placeholder={editObj ? '留空表示不更改' : 'sk-...'} />
            </label>
            <label className="f" style={{ flex: 1, minWidth: 160 }}>
              模型名称
              <input name="model_name" required maxLength={160} defaultValue={editObj?.model_name ?? ''} placeholder="如：deepseek-chat / gpt-4o" />
            </label>
            <label className="f" style={{ flex: 1, minWidth: 140 }}>
              备用模型（选填）
              <input name="fallback_model" maxLength={160} defaultValue={editObj?.fallback_model ?? ''} />
            </label>
          </div>
          <div className="row w">
            <label className="f" style={{ flex: 1, minWidth: 120 }}>
              最大上下文（tokens）
              <input name="max_context_tokens" type="number" min={4096} max={2000000} required defaultValue={editObj?.max_context_tokens ?? 128000} />
            </label>
            <label className="f" style={{ flex: 1, minWidth: 120 }}>
              最大输出（tokens）
              <input name="max_output_tokens" type="number" min={256} max={200000} required defaultValue={editObj?.max_output_tokens ?? 8192} />
            </label>
            <label className="f" style={{ flex: 1, minWidth: 120 }}>
              思考档位
              <select name="thinking_level" defaultValue={editObj?.thinking_level ?? 'off'}>
                <option value="off">关闭</option>
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </select>
            </label>
          </div>
          <div className="row w">
            <label className="f" style={{ flex: 1, minWidth: 140 }}>
              输入单价（每百万 tokens，选填）
              <input name="input_cost_per_million" type="number" step="any" min={0} defaultValue={editObj?.input_cost_per_million ?? ''} />
            </label>
            <label className="f" style={{ flex: 1, minWidth: 140 }}>
              输出单价（每百万 tokens，选填）
              <input name="output_cost_per_million" type="number" step="any" min={0} defaultValue={editObj?.output_cost_per_million ?? ''} />
            </label>
            <label className="row" style={{ alignSelf: 'flex-end', cursor: 'pointer', paddingBottom: 6 }}>
              <input type="checkbox" name="is_default" defaultChecked={editObj?.is_default ?? false} />
              <span>设为默认来源</span>
            </label>
          </div>
          <div className="row">
            <button type="submit" className="btn sm" disabled={!online || saving}>{saving ? '正在保存…' : '保存模型来源'}</button>
            <button type="button" className="btn ghost sm" disabled={saving} onClick={() => setEditing(null)}>取消</button>
          </div>
        </form>
      )}

      <ul className="col" style={{ gap: 8 }}>
        {profiles.length === 0 && <li className="mut">尚未配置任何模型来源。</li>}
        {profiles.map((profile) => (
          <li key={profile.id} className="card row w" style={{ padding: '10px 12px' }}>
            <div className="sp" style={{ minWidth: 0 }}>
              <div className="row w" style={{ gap: 6 }}>
                <strong>{profile.title}</strong>
                {profile.is_default && <span className="bd ok">默认</span>}
                <span className="bd">{profile.source_kind === 'env' ? '环境变量' : '自定义加密'}</span>
                <span className="bd info">{thinkingLabels[profile.thinking_level]}</span>
              </div>
              <div className="mut mono" style={{ fontSize: 12, marginTop: 4, overflowWrap: 'anywhere' }}>
                模型 {profile.model_name} · 密钥 {profile.key_hint} · 上下文 {profile.max_context_tokens.toLocaleString()} · 输出 {profile.max_output_tokens.toLocaleString()}
              </div>
              <div className="mut mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{profile.base_url}</div>
            </div>
            {profile.source_kind === 'custom' && (
              <div className="row">
                <button type="button" className="btn ghost sm" disabled={!online || saving || !secretConfigured}
                  onClick={() => { setError(''); setEditing(profile); }}>编辑</button>
                <button type="button" className="btn d sm" disabled={!online || saving}
                  onClick={() => void remove(profile)}>删除</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
