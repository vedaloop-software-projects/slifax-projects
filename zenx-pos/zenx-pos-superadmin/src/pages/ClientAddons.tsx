import { useEffect, useState, type FormEvent } from 'react'
import { api, type ClientAiSettings, type ClientPurchaseSettings, type PurchaseAreaAccess, type RetailZenxSettings } from '../api'
import { Empty, FieldLabel, Modal } from '../ui'

const runsText = (runs: number) => `${runs} run${runs === 1 ? '' : 's'}`

const errorText = (reason: unknown) => reason instanceof Error ? reason.message : 'Something went wrong.'
const dayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
const check = { minHeight: 0, width: 15, height: 15 }

// Per-client ZenxPOS AI: on/off, credits per day and recent use (opened from Client Management).
export function ClientAiModal({ clientId, businessName, onClose }: { clientId: string; businessName: string; onClose: () => void }) {
  const [data, setData] = useState<ClientAiSettings>(), [form, setForm] = useState({ enabled: true, dailyCredits: '' })
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [saving, setSaving] = useState(false)
  const apply = (next: ClientAiSettings) => { setData(next); setForm({ enabled: next.enabled, dailyCredits: next.dailyCredits === null ? '' : String(next.dailyCredits) }) }
  useEffect(() => { void api.clientAi(clientId).then(apply).catch((reason) => setError(errorText(reason))) }, [clientId])
  async function save(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError(''); setNotice('')
    try { apply(await api.saveClientAi(clientId, { enabled: form.enabled, dailyCredits: form.dailyCredits.trim() === '' ? null : Number(form.dailyCredits) })); setNotice('ZenxPOS AI settings saved. The store sees the change the next time its app refreshes permissions or signs in.') } catch (reason) { setError(errorText(reason)) } finally { setSaving(false) }
  }
  return <Modal title={`ZenxPOS AI · ${businessName}`} onClose={onClose} wide>
    {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
    {!data && !error && <div className="loading-bar">Loading…</div>}
    {data && <>
      <div className="metric-grid compact">
        <div className="metric"><span>Status</span><b>{data.enabled ? 'On' : 'Off'}</b><small>{data.enabled ? 'AI buttons show in the app' : 'AI is hidden in the app'}</small></div>
        <div className="metric"><span>Credits per day</span><b>{data.effectiveDailyCredits}</b><small>{!data.enabled ? `Saved: ${data.dailyCredits ?? `default ${data.defaultDailyCredits}`}` : data.dailyCredits === null ? 'Platform default' : 'Client credits'}</small></div>
        <div className="metric"><span>Used today · {dayText(data.today.day)}</span><b>{data.today.used}</b><small>{data.today.left} left</small></div>
        <div className="metric"><span>Last 7 days</span><b>{data.recent.reduce((sum, row) => sum + row.credits, 0)}</b><small>{runsText(data.recent.reduce((sum, row) => sum + row.runs, 0))}</small></div>
      </div>
      <form className="form-section" onSubmit={save}><h3>Plan</h3><p className="section-help">Credits renew every day at midnight in the store's time zone. Each AI feature uses its own number of credits; running the same thing again the same day is free. Leave credits blank to follow Platform Settings.</p><div className="form-grid thirds">
        <label className="checkbox-row"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })}/> ZenxPOS AI enabled</label>
        <label><FieldLabel>Credits per day</FieldLabel><input type="number" min={0} max={10000} step={1} value={form.dailyCredits} placeholder={`Default ${data.defaultDailyCredits}`} onChange={(e) => setForm({ ...form, dailyCredits: e.target.value })}/></label>
      </div><div className="form-actions"><button className="button primary" disabled={saving}>{saving ? 'Saving…' : 'Save plan'}</button></div></form>
      <div className="form-section"><h3>Used today</h3><div className="table-wrap"><table><thead><tr><th>Feature</th><th>Runs</th><th>Credits</th></tr></thead><tbody>{data.today.usage.map((row) => <tr key={row.feature}><td>{row.label}</td><td>{row.runs}</td><td>{row.credits}</td></tr>)}</tbody></table>{data.today.usage.length === 0 && <Empty title="No AI runs today" text="Each run the store makes today appears here."/>}</div></div>
      <div className="form-section"><h3>Last 7 days</h3><div className="table-wrap"><table><thead><tr><th>Day</th><th>Runs</th><th>Credits used</th></tr></thead><tbody>{data.recent.map((row) => <tr key={row.day}><td>{dayText(row.day)}</td><td>{row.runs}</td><td>{row.credits}</td></tr>)}</tbody></table></div></div>
    </>}
    <div className="form-actions"><button className="button ghost" onClick={onClose}>Close</button></div>
  </Modal>
}

type Action = 'view' | 'add' | 'edit'
const ACTIONS: { key: Action; label: string }[] = [{ key: 'view', label: 'View' }, { key: 'add', label: 'Add' }, { key: 'edit', label: 'Edit' }]

// Per-client Purchase screens with view / add / edit. The store's roles get at most this.
export function ClientPurchaseModal({ clientId, businessName, onClose }: { clientId: string; businessName: string; onClose: () => void }) {
  const [data, setData] = useState<ClientPurchaseSettings>(), [areas, setAreas] = useState<PurchaseAreaAccess[]>([])
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [saving, setSaving] = useState(false)
  const apply = (next: ClientPurchaseSettings) => { setData(next); setAreas(next.areas) }
  useEffect(() => { void api.clientPurchase(clientId).then(apply).catch((reason) => setError(errorText(reason))) }, [clientId])
  // Add or edit needs view; taking view away takes add and edit too.
  const toggle = (key: string, action: Action, on: boolean) => setAreas((current) => current.map((area) => {
    if (area.key !== key) return area
    if (action === 'view') return on ? { ...area, view: 1 } : { ...area, view: 0, add: 0, edit: 0 }
    return { ...area, [action]: on ? 1 : 0, view: on ? 1 : area.view }
  }))
  const setColumn = (action: Action, on: boolean) => setAreas((current) => current.map((area) => action === 'view' ? (on ? { ...area, view: 1 } : { ...area, view: 0, add: 0, edit: 0 }) : { ...area, [action]: on ? 1 : 0, view: on ? 1 : area.view }))
  const setAll = (on: boolean) => setAreas((current) => current.map((area) => ({ ...area, view: on ? 1 : 0, add: on ? 1 : 0, edit: on ? 1 : 0 })))
  async function save(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError(''); setNotice('')
    try { apply(await api.saveClientPurchase(clientId, areas)); setNotice('Purchase access saved. The store sees the change the next time its app refreshes permissions or signs in.') } catch (reason) { setError(errorText(reason)) } finally { setSaving(false) }
  }
  const open = areas.filter((area) => area.view || area.add || area.edit).length
  return <Modal title={`Purchase access · ${businessName}`} onClose={onClose} wide>
    {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
    {!data && !error && <div className="loading-bar">Loading…</div>}
    {data && <form onSubmit={save}>
      <div className={`alert ${data.plan.includesPurchase || data.plan.trialActive ? 'info' : 'error'}`}>
        {data.plan.includesPurchase ? `Plan: ${data.plan.name} — includes Purchase.` : data.plan.trialActive ? `Plan: ${data.plan.name ?? 'none'} — Purchase is open on the free trial.` : `Plan: ${data.plan.name ?? 'none'} — Purchase is not in this plan. The store sees Purchase locked with "Upgrade to Premium" until its plan includes it; these settings apply then.`}
      </div>
      <div className="form-section"><h3>Purchase screens this store may use · {open} of {areas.length}</h3><p className="section-help">The store's admin and every role get at most what is ticked here; the store's admin gives each role its share in Access Levels → Purchase. Unticked screens disappear from the store's app and its server refuses them. Settings saved in Access Levels are kept and work again if a screen is ticked later.{!data.custom && ' This store has never been limited, so every screen is open.'}</p>
        <div className="table-wrap"><table><thead><tr><th>Screen</th>{ACTIONS.map((action) => <th key={action.key} style={{ textAlign: 'center' }}><label className="checkbox-row" style={{ flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 6 }}><input type="checkbox" style={check} aria-label={`${action.label} on every screen`} checked={areas.every((area) => area[action.key] === 1)} onChange={(e) => setColumn(action.key, e.target.checked)}/>{action.label}</label></th>)}</tr></thead>
          <tbody>{areas.map((area) => <tr key={area.key}><td><b>{area.name}</b></td>{ACTIONS.map((action) => <td key={action.key} style={{ textAlign: 'center' }}><input type="checkbox" style={check} aria-label={`${action.label} · ${area.name}`} checked={area[action.key] === 1} onChange={(e) => toggle(area.key, action.key, e.target.checked)}/></td>)}</tr>)}</tbody></table></div>
      </div>
      <div className="form-actions"><button type="button" className="button ghost" onClick={() => setAll(false)}>Turn all off</button><button type="button" className="button ghost" onClick={() => setAll(true)}>Allow all</button><button className="button primary" disabled={saving}>{saving ? 'Saving…' : 'Save purchase access'}</button></div>
    </form>}
    <div className="form-actions"><button className="button ghost" onClick={onClose}>Close</button></div>
  </Modal>
}

const stampText = (value: string | null) => value ? new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—'

// Per-client RetailZenx (desktop POS) sync: on/off, the store sync key, and the codes RetailZenx
// files ZenxPOS bills under (opened from Client Management).
export function ClientRetailZenxModal({ clientId, businessName, onClose }: { clientId: string; businessName: string; onClose: () => void }) {
  type Form = { enabled: boolean; posMachineNo: string; userCode: string; sale: string; refund: string; cancelled: string; paymentCodes: Record<string, string> }
  const [data, setData] = useState<RetailZenxSettings>(), [form, setForm] = useState<Form>()
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [saving, setSaving] = useState(false), [generating, setGenerating] = useState(false)
  const [newKey, setNewKey] = useState(''), [copied, setCopied] = useState(false)
  // Staging super admin makes test keys, production makes live keys; the admin can still change it.
  const [environment, setEnvironment] = useState<'sandbox' | 'production'>(/staging|localhost|127\.0\.0\.1/.test(window.location.hostname) ? 'sandbox' : 'production')
  const apply = (next: RetailZenxSettings) => {
    setData(next)
    setForm({
      enabled: next.enabled, posMachineNo: next.settings.posMachineNo === null ? '' : String(next.settings.posMachineNo), userCode: next.settings.userCode,
      sale: next.settings.billModes.sale, refund: next.settings.billModes.refund, cancelled: next.settings.billModes.cancelled,
      paymentCodes: Object.fromEntries(next.paymentModes.map((mode) => [mode.name, next.settings.paymentCodes[mode.name.trim().toLowerCase()] ?? ''])),
    })
  }
  useEffect(() => { void api.clientRetailZenx(clientId).then(apply).catch((reason) => setError(errorText(reason))) }, [clientId])
  const settingsOf = (value: Form) => ({
    posMachineNo: value.posMachineNo.trim() === '' ? null : Number(value.posMachineNo), userCode: value.userCode.trim(),
    billModes: { sale: value.sale.trim(), refund: value.refund.trim(), cancelled: value.cancelled.trim() },
    paymentCodes: Object.fromEntries(Object.entries(value.paymentCodes).filter(([, code]) => code.trim() !== '').map(([name, code]) => [name, code.trim().toUpperCase()])),
  })
  async function save(event: FormEvent) {
    event.preventDefault(); if (!form) return
    setSaving(true); setError(''); setNotice('')
    try { apply(await api.saveClientRetailZenx(clientId, { enabled: form.enabled, settings: settingsOf(form) })); setNotice(form.enabled ? 'RetailZenx sync settings saved. RetailZenx can call ZenxPOS with this store\'s key.' : 'Saved. RetailZenx sync is off: calls with this store\'s key are refused.') }
    catch (reason) { setError(errorText(reason)) } finally { setSaving(false) }
  }
  async function generate() {
    if (data?.hasKey && !window.confirm('Generate a new key? The current key stops working at once, so RetailZenx must be given the new one.')) return
    setGenerating(true); setError(''); setNotice(''); setCopied(false)
    try { const result = await api.generateRetailZenxKey(clientId, environment); setNewKey(result.key); apply(result) }
    catch (reason) { setError(errorText(reason)) } finally { setGenerating(false) }
  }
  async function copy() { try { await navigator.clipboard.writeText(newKey); setCopied(true) } catch { setCopied(false) } }
  const apiBase = `${window.location.origin}/api/retailzenx/v1`
  return <Modal title={`RetailZenx sync · ${businessName}`} onClose={onClose} wide>
    {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
    {!data && !error && <div className="loading-bar">Loading…</div>}
    {data && form && <>
      {!data.retail && <div className="alert error">This store is not a retail store. RetailZenx sync is for retail stores only.</div>}
      <div className="metric-grid compact">
        <div className="metric"><span>Status</span><b>{data.enabled ? 'On' : 'Off'}</b><small>{data.enabled ? 'RetailZenx can sync' : 'Calls are refused'}</small></div>
        <div className="metric"><span>Sync key</span><b>{data.keyLast4 ? `…${data.keyLast4}` : 'None'}</b><small>{data.keyCreatedAt ? `${data.environment === 'production' ? 'Live' : 'Test'} · ${stampText(data.keyCreatedAt)}` : 'Generate one below'}</small></div>
        <div className="metric"><span>Bills from</span><b>{data.goLiveAt ? new Date(data.goLiveAt).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : '—'}</b><small>Bills made after the first key are sent</small></div>
        <div className="metric"><span>POS number</span><b>{data.settings.posMachineNo ?? '—'}</b><small>{data.settings.posMachineNo ? 'ZenxPOS bills in RetailZenx' : 'Needed before bills sync'}</small></div>
      </div>

      <div className="form-section"><h3>Store sync key</h3>
        <p className="section-help">RetailZenx sends this key on every call as <code>Authorization: Bearer &lt;key&gt;</code>. It names this store, never expires, and is shown only once. ZenxPOS keeps only a fingerprint of it. A new key stops the old one at once.</p>
        {newKey && <div className="alert success"><b>Copy this key now. It is not shown again.</b><div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}><code style={{ userSelect: 'all', wordBreak: 'break-all', flex: '1 1 320px' }}>{newKey}</code><button type="button" className="button ghost" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy key'}</button></div><div style={{ marginTop: 8 }}>Base URL for RetailZenx: <code style={{ userSelect: 'all' }}>{apiBase}</code></div></div>}
        <div className="form-grid thirds">
          <label><FieldLabel>Key type</FieldLabel><select value={environment} onChange={(e) => setEnvironment(e.target.value as 'sandbox' | 'production')}><option value="sandbox">Test (staging)</option><option value="production">Live (production)</option></select></label>
        </div>
        <div className="form-actions"><button type="button" className="button primary" disabled={generating || !data.retail} onClick={() => void generate()}>{generating ? 'Generating…' : data.hasKey ? 'Generate new key' : 'Generate key'}</button></div>
      </div>

      <form className="form-section" onSubmit={save}><h3>Sync settings</h3>
        <p className="section-help">How RetailZenx files the bills made on ZenxPOS counters. Ask the RetailZenx team for its codes. Reserve a POS number that no RetailZenx counter uses, so bill numbers never clash.</p>
        <div className="form-grid thirds">
          <label className="checkbox-row"><input type="checkbox" checked={form.enabled} disabled={!data.hasKey} onChange={(e) => setForm({ ...form, enabled: e.target.checked })}/> RetailZenx sync on</label>
          <label><FieldLabel>POS number for ZenxPOS</FieldLabel><input type="number" min={1} max={999999} step={1} value={form.posMachineNo} placeholder="e.g. 90" onChange={(e) => setForm({ ...form, posMachineNo: e.target.value })}/></label>
          <label><FieldLabel required>RetailZenx user id</FieldLabel><input required maxLength={5} value={form.userCode} onChange={(e) => setForm({ ...form, userCode: e.target.value })}/></label>
          <label><FieldLabel required>BillMode: sale</FieldLabel><input required maxLength={2} value={form.sale} onChange={(e) => setForm({ ...form, sale: e.target.value })}/></label>
          <label><FieldLabel required>BillMode: refund</FieldLabel><input required maxLength={2} value={form.refund} onChange={(e) => setForm({ ...form, refund: e.target.value })}/></label>
          <label><FieldLabel required>BillMode: cancelled</FieldLabel><input required maxLength={2} value={form.cancelled} onChange={(e) => setForm({ ...form, cancelled: e.target.value })}/></label>
        </div>
        <h3>Payment codes</h3>
        <p className="section-help">The RetailZenx PaymentCode for each of this store's payment modes. A blank one is sent as its first two letters, which can clash (Cash and Card both become CA).</p>
        {data.paymentModes.length === 0 ? <Empty title="No payment modes" text="This store has no payment modes in ZenxPOS yet."/> : <div className="table-wrap"><table><thead><tr><th>ZenxPOS payment mode</th><th>RetailZenx code</th><th>Sent now</th></tr></thead><tbody>{data.paymentModes.map((mode) => <tr key={mode.name}><td>{mode.name}{mode.active ? '' : ' (inactive)'}</td><td><input maxLength={2} style={{ width: 70 }} value={form.paymentCodes[mode.name] ?? ''} placeholder={mode.code} onChange={(e) => setForm({ ...form, paymentCodes: { ...form.paymentCodes, [mode.name]: e.target.value } })}/></td><td>{mode.code}{mode.mapped ? '' : ' (default)'}</td></tr>)}</tbody></table></div>}
        <div className="form-actions"><button className="button primary" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button></div>
      </form>
    </>}
    <div className="form-actions"><button className="button ghost" onClick={onClose}>Close</button></div>
  </Modal>
}
