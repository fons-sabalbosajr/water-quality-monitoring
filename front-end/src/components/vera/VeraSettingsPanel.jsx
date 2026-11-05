// Developer Manager → VERA Assistant: settings, the models VERA can use, and the
// log of what it did. API keys are never shown or editable here, only whether the
// server has one. Questions and answers are never stored, so none can be listed.

import { useEffect, useState } from 'react';
import {
  Alert, AutoComplete, Button, Card, Col, InputNumber, Row as GridRow, Select, Slider, Space, Statistic, Switch, Table, Tabs, Tag,
} from 'antd';
import {
  ApiOutlined, CheckCircleOutlined, CloseCircleOutlined, MessageOutlined, ReloadOutlined, SaveOutlined,
} from '@ant-design/icons';
import api from '../../api/axios';
import { toastSaved, alertError } from '../../utils/swal';
import { logActivity } from '../../utils/appLog';
import { useTablePagination } from '../../utils/tablePagination';
import { VeraFlame } from './VeraMark';

const PROVIDER_LABELS = { gemini: 'Google Gemini', groq: 'Groq (free tier)', anthropic: 'Anthropic (Claude)', none: 'Rule-based only (no model)' };

const Row = ({ label, hint, children }) => (
  <div className="vera-settings-row" style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 260px) 1fr', gap: 16, alignItems: 'center', padding: '12px 0', borderBottom: '1px solid var(--border)' }}>
    <div>
      <div style={{ fontWeight: 600 }}>{label}</div>
      {hint && <div className="section-desc" style={{ margin: '2px 0 0', fontSize: '0.8rem' }}>{hint}</div>}
    </div>
    <div style={{ minWidth: 0 }}>{children}</div>
  </div>
);

const SAVED_FIELDS = ['enabled', 'allowCrud', 'provider', 'model', 'temperature', 'maxOutputTokens', 'dailyLimitPerUser', 'dailyLimit', 'requestTimeoutMs',
  'semanticCache', 'modelRouting', 'crossProviderFallback', 'chatModelChoice', 'publicEnabled', 'roleAccess'];

function SettingsTab({ currentUser, meta, setMeta }) {
  const [draft, setDraft] = useState(meta.settings);
  const [models, setModels] = useState([]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const set = (key) => (value) => setDraft((d) => ({ ...d, [key]: value }));
  const usesModel = draft.provider !== 'none';

  useEffect(() => {
    if (!usesModel) return;
    api.get('/vera/settings/models', { params: { provider: draft.provider } })
      .then(({ data }) => setModels(data?.models || []))
      .catch(() => setModels([]));
  }, [draft.provider, usesModel]);

  const save = async () => {
    setSaving(true);
    try {
      const body = Object.fromEntries(SAVED_FIELDS.filter((key) => draft[key] !== undefined).map((key) => [key, draft[key]]));
      const { data } = await api.patch('/vera/settings', body);
      setDraft(data.settings);
      setMeta((m) => ({ ...m, settings: data.settings, status: data.status, roleAccess: data.roleAccess }));
      toastSaved('VERA settings saved.');
      logActivity('Updated VERA settings', { provider: draft.provider, model: draft.model, enabled: draft.enabled, allowCrud: draft.allowCrud }, currentUser);
    } catch (err) {
      alertError(err?.response?.data?.message || 'Failed to save VERA settings.');
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const { data } = await api.post('/vera/settings/test', null, { timeout: 60000 });
      setTestResult({
        ok: true,
        text: data.degraded
          ? `${data.configuredModel} is not answering, but ${data.model} is (${data.durationMs} ms).`
          : `${data.model} answered in ${data.durationMs} ms.`,
      });
    } catch (err) {
      setTestResult({ ok: false, text: err?.response?.data?.message || 'Connection test failed.' });
    } finally {
      setTesting(false);
    }
  };

  const setRoleAccess = (role, capability, on) => setDraft((d) => ({
    ...d,
    roleAccess: { ...(d.roleAccess || {}), [role]: { ...(d.roleAccess?.[role] || {}), [capability]: on } },
  }));
  const roleOn = (role, capability) => draft.roleAccess?.[role]?.[capability] !== false;

  const dirty = JSON.stringify(draft) !== JSON.stringify(meta.settings);
  const { status } = meta;
  const selected = status.providers.find((p) => p.id === draft.provider);

  return (
    <>
      {!status.masterEnabled && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="The AI models are switched off on the server"
          description="Set AUTOMATION_AGENT_ENABLED=true in the server environment and restart it. Until then VERA answers with its rule-based assistant."
        />
      )}

      <Row label="Enable VERA" hint="Shows the Ask VERA assistant to every signed-in user.">
        <Switch checked={draft.enabled} onChange={set('enabled')} />
      </Row>
      <Row label="Allow data changes" hint="Admins and developers can ask VERA to edit readings, sampling dates and stations. Every change needs their explicit Confirm.">
        <Switch checked={draft.allowCrud} onChange={set('allowCrud')} />
      </Row>
      <Row label="Public pages" hint="VERA on the Welcome, sign-in and public dashboard pages, for visitors who are not signed in. It has help articles only: no data and no account lookups.">
        <Switch checked={draft.publicEnabled === true} onChange={set('publicEnabled')} />
      </Row>
      <Row label="Provider" hint="The provider tried first. Rule-based mode answers common data questions without a model.">
        <Select
          value={draft.provider}
          onChange={(value) => setDraft((d) => ({ ...d, provider: value, model: '' }))}
          style={{ width: 260 }}
          options={meta.providerChoices.map((id) => ({ value: id, label: PROVIDER_LABELS[id] || id }))}
        />
      </Row>
      <Row label="Model" hint={`Leave blank for the server default${selected ? ` (${selected.defaultModel})` : ''}.`}>
        <AutoComplete
          value={draft.model}
          onChange={set('model')}
          style={{ width: 320, maxWidth: '100%' }}
          placeholder={selected?.defaultModel}
          options={models.map((m) => ({ value: m }))}
          filterOption={(input, option) => option.value.toLowerCase().includes(input.toLowerCase())}
          disabled={!usesModel}
        />
      </Row>
      <Row label="API keys" hint="Set in the server environment. A key is never sent to the browser.">
        <Space wrap>
          {status.providers.map((p) => (
            <Tag key={p.id} icon={p.keyPresent ? <CheckCircleOutlined /> : <CloseCircleOutlined />} color={p.keyPresent ? 'success' : 'default'}>
              {p.envKey}
            </Tag>
          ))}
          <Button icon={<ApiOutlined />} loading={testing} disabled={!usesModel || !status.operational} onClick={test}>Test connection</Button>
          {testResult && <Tag color={testResult.ok ? 'success' : 'error'} style={{ whiteSpace: 'normal' }}>{testResult.text}</Tag>}
        </Space>
      </Row>
      <Row label="Semantic cache" hint="A rewording of a help question already answered costs no request. Answers that used monitoring data are never cached.">
        <Switch checked={draft.semanticCache !== false} onChange={set('semanticCache')} />
      </Row>
      <Row label="Model routing" hint="Short help questions start at the provider's light model, which has its own quota.">
        <Switch checked={draft.modelRouting !== false} onChange={set('modelRouting')} />
      </Row>
      <Row label="Other providers as fallback" hint="When the provider's models cannot answer, use another provider that has a key, free before paid.">
        <Switch checked={draft.crossProviderFallback !== false} onChange={set('crossProviderFallback')} />
      </Row>
      <Row label="Model picker in the chat" hint="Lets developers and administrators choose which model answers them.">
        <Switch checked={draft.chatModelChoice !== false} onChange={set('chatModelChoice')} />
      </Row>
      <Row label="Role access" hint="Off for AI model answers: nothing that role types is sent to a provider. Off for monitoring data: VERA answers from the help library only.">
        <Space orientation="vertical" size={8}>
          {meta.roleAccess.map(({ role, label }) => (
            <Space key={role} wrap size={16}>
              <span style={{ display: 'inline-block', minWidth: 110, fontWeight: 600 }}>{label}</span>
              {Object.entries(meta.capabilities).map(([capability, title]) => (
                <span key={capability}>
                  <Switch size="small" checked={roleOn(role, capability)} onChange={(on) => setRoleAccess(role, capability, on)} /> {title}
                </span>
              ))}
            </Space>
          ))}
        </Space>
      </Row>
      <Row label="Temperature" hint="Lower is more literal. VERA's figures always come from tools, not the model. Claude ignores this.">
        <Slider min={0} max={1} step={0.05} value={draft.temperature} onChange={set('temperature')} style={{ maxWidth: 320 }} disabled={!usesModel} />
      </Row>
      <Row label="Max answer length" hint="Output tokens per reply.">
        <InputNumber min={256} max={8192} step={128} value={draft.maxOutputTokens} onChange={set('maxOutputTokens')} />
      </Row>
      <Row label="Daily limit per user" hint="Messages per user per day. 0 means no limit.">
        <InputNumber min={0} max={5000} value={draft.dailyLimitPerUser} onChange={set('dailyLimitPerUser')} />
      </Row>
      <Row label="Daily limit for everyone" hint="Messages per day across the office and the public pages. 0 means no limit.">
        <InputNumber min={0} max={100000} value={draft.dailyLimit} onChange={set('dailyLimit')} />
      </Row>
      <Row label="Request timeout" hint="Seconds before an answer is abandoned. Between 45 and 55 in practice, so slower models get time and a proxy does not cut them off.">
        <InputNumber min={5} max={120} value={Math.round(draft.requestTimeoutMs / 1000)} onChange={(v) => set('requestTimeoutMs')((Number(v) || 45) * 1000)} suffix="s" />
      </Row>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginTop: 16, flexWrap: 'wrap' }}>
        <span className="section-desc" style={{ margin: 0 }}>
          {meta.settings?.updatedAt ? `Last saved ${new Date(meta.settings.updatedAt).toLocaleString()}` : 'Using default settings.'}
        </span>
        <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty} onClick={save}>Save VERA settings</Button>
      </div>

      <Alert
        style={{ marginTop: 16 }}
        type="info"
        showIcon
        title="How VERA stays accurate"
        description="Every figure VERA reports is computed on the server from the stored WQM years. The model only chooses which calculation to run and phrases the result; without a model VERA runs the same calculations through its rule-based router. Injection attempts and requests for credentials are refused before a model is reached, and every answer is screened for secrets. Data changes are proposals that apply only after the admin confirms, and are rejected if the value changed in the meantime."
      />
    </>
  );
}

const STATUS_TAGS = { ready: 'success', resting: 'warning', 'no-key': 'default', unused: 'default' };

function ModelsTab() {
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reloads, setReloads] = useState(0);
  const { pagination } = useTablePagination('vera-models');

  useEffect(() => {
    let cancelled = false;
    api.get('/vera/models')
      .then(({ data }) => { if (!cancelled) { setReport(data); setError(''); } })
      .catch((err) => { if (!cancelled) setError(err?.response?.data?.message || 'Could not load the model usage.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reloads]);
  const reload = () => {
    setLoading(true);
    setReloads((n) => n + 1);
  };

  if (error) return <Alert type="error" showIcon title={error} />;
  if (!report) return <div className="app-loading compact"><span />Loading models…</div>;

  const { cache, totals } = report;
  const asked = cache.hits + cache.misses;
  const columns = [
    {
      title: 'Model',
      key: 'model',
      render: (_, m) => (
        <div>
          <div style={{ fontWeight: 600 }}>{m.model}</div>
          <div className="section-desc" style={{ margin: 0, fontSize: '0.78rem' }}>{m.provider} · {m.role}</div>
        </div>
      ),
    },
    {
      title: 'Status',
      key: 'status',
      render: (_, m) => (
        <div>
          <Tag color={STATUS_TAGS[m.status]}>{m.status === 'no-key' ? 'no key' : m.status}</Tag>
          {m.restingUntil && <div className="section-desc" style={{ margin: '2px 0 0', fontSize: '0.78rem' }}>{m.reason}, until {new Date(m.restingUntil).toLocaleTimeString()}</div>}
        </div>
      ),
    },
    { title: 'Today', key: 'today', render: (_, m) => `${m.today.ok} ok, ${m.today.failed} failed` },
    { title: 'Tokens today', key: 'tokens', render: (_, m) => (m.today.inputTokens + m.today.outputTokens).toLocaleString() },
    { title: 'Average time', key: 'time', render: (_, m) => (m.today.avgMs != null ? `${(m.today.avgMs / 1000).toFixed(1)} s` : '—') },
    { title: 'Allowance left', key: 'left', render: (_, m) => (m.available?.requests ? `${m.available.requests.left} of ${m.available.requests.of}` : 'Not known yet') },
    { title: 'Last error', key: 'error', render: (_, m) => (m.lastErrorCode && m.lastErrorAt ? `${m.lastErrorCode}, ${new Date(m.lastErrorAt).toLocaleString()}` : '—') },
  ];

  return (
    <>
      {!report.masterEnabled && (
        <Alert type="warning" showIcon style={{ marginBottom: 12 }} title="AUTOMATION_AGENT_ENABLED is not true on the server, so no model is called." />
      )}
      <GridRow gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={12} md={6}><Card size="small"><Statistic title="Model calls today" value={totals.calls} /></Card></Col>
        <Col xs={12} md={6}><Card size="small"><Statistic title="Tokens today" value={totals.inputTokens + totals.outputTokens} /></Card></Col>
        <Col xs={12} md={6}><Card size="small"><Statistic title="Answers in cache" value={cache.entries} /></Card></Col>
        <Col xs={12} md={6}><Card size="small"><Statistic title="Cache hits since restart" value={cache.hits} suffix={asked ? `/ ${asked}` : ''} /></Card></Col>
      </GridRow>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={reload}>Refresh</Button>
      </div>
      <Table size="small" rowKey={(m) => `${m.provider}|${m.model}`} columns={columns} dataSource={report.models} pagination={pagination} scroll={{ x: 860 }} />
    </>
  );
}

function LogsTab() {
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [source, setSource] = useState();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reloads, setReloads] = useState(0);
  const { pagination, onTotalChange } = useTablePagination('vera-logs');
  const { current, pageSize } = pagination;

  useEffect(() => {
    let cancelled = false;
    api.get('/vera/logs', { params: { page: current, pageSize, ...(source ? { source } : {}) } })
      .then(({ data }) => {
        if (cancelled) return;
        setRows(data.rows || []);
        setTotal(data.total || 0);
        onTotalChange(data.total || 0);
        setError('');
      })
      .catch((err) => { if (!cancelled) setError(err?.response?.data?.message || 'Could not load the VERA logs.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [current, pageSize, source, onTotalChange, reloads]);
  const reload = () => {
    setLoading(true);
    setReloads((n) => n + 1);
  };

  const columns = [
    { title: 'When', dataIndex: 'at', render: (at) => new Date(at).toLocaleString() },
    { title: 'Who', key: 'who', render: (_, r) => (r.action === 'public-chat' ? 'Public visitor' : r.userName || '—') },
    { title: 'Page', dataIndex: 'page', render: (page) => page || '—' },
    { title: 'Source', dataIndex: 'source', render: (value, r) => <Tag color={value === 'model' ? 'blue' : value === 'cache' ? 'green' : 'default'}>{value}{r.guardrail ? ' · screened' : ''}</Tag> },
    { title: 'Model', dataIndex: 'model', render: (model, r) => model || r.code || '—' },
    { title: 'Tools', dataIndex: 'toolCalls', render: (tools) => (tools?.length ? tools.join(', ') : '—') },
    { title: 'Tokens', key: 'tokens', render: (_, r) => (r.inputTokens || r.outputTokens ? (r.inputTokens + r.outputTokens).toLocaleString() : '—') },
    { title: 'Time', dataIndex: 'durationMs', render: (ms) => `${(ms / 1000).toFixed(1)} s` },
  ];

  return (
    <>
      <Alert type="info" showIcon style={{ marginBottom: 12 }} title="Metadata only. The question and the answer are never stored, so none can be listed." />
      {error && <Alert type="error" showIcon style={{ marginBottom: 12 }} title={error} />}
      <Space wrap style={{ marginBottom: 8 }}>
        <Select
          allowClear
          placeholder="All sources"
          value={source}
          onChange={setSource}
          style={{ width: 180 }}
          options={[
            { value: 'model', label: 'AI model' },
            { value: 'cache', label: 'Semantic cache' },
            { value: 'fallback', label: 'Rule-based' },
            { value: 'guard', label: 'Guardrail' },
          ]}
        />
        <Button icon={<ReloadOutlined />} loading={loading} onClick={reload}>Refresh</Button>
      </Space>
      <Table size="small" rowKey="_id" loading={loading} columns={columns} dataSource={rows} pagination={{ ...pagination, total }} scroll={{ x: 860 }} />
    </>
  );
}

export default function VeraSettingsPanel({ currentUser }) {
  const [meta, setMeta] = useState(null);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    api.get('/vera/settings')
      .then(({ data }) => setMeta(data))
      .catch((err) => setLoadError(err?.response?.data?.message || 'Could not load VERA settings.'));
  }, []);

  if (loadError) return <Alert type="error" showIcon title={loadError} />;
  if (!meta) return <div className="app-loading compact"><span />Loading VERA settings…</div>;

  const { settings, status } = meta;
  const mode = settings.enabled === false
    ? 'Turned off for all users'
    : status.operational ? `Online · ${status.model}` : 'Online · Rule-based data assistant (no model)';

  return (
    <div className="vera-settings">
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px', borderRadius: 12, background: 'linear-gradient(135deg, #101f43 0%, #253c78 60%, #446acb 160%)', color: '#fff', marginBottom: 16, flexWrap: 'wrap' }}>
        <VeraFlame size={44} state="burning" theme="dark" label="VERA" />
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={{ fontSize: 17, fontWeight: 700 }}>VERA, the Virtual Environmental Response Assistant</div>
          <div style={{ fontSize: 12.5, opacity: 0.9 }}>{mode}</div>
        </div>
        <Button icon={<MessageOutlined />} onClick={() => window.dispatchEvent(new CustomEvent('vera:open', { detail: { ask: 'Which waterbodies have the most guideline failures?' } }))}>
          Try VERA
        </Button>
      </div>

      <Tabs
        items={[
          { key: 'settings', label: 'Settings', children: <SettingsTab currentUser={currentUser} meta={meta} setMeta={setMeta} /> },
          { key: 'models', label: 'Models', children: <ModelsTab />, destroyOnHidden: true },
          { key: 'logs', label: 'Logs', children: <LogsTab />, destroyOnHidden: true },
        ]}
      />
    </div>
  );
}
