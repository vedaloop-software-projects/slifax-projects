import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, type Plan, type PlanInput } from '../api'
import { Empty, FieldLabel, Modal, PageHeader } from '../ui'

const PRICE_NOTE_HINT = 'Per month. WhatsApp messages and ZenxPOS AI credits are charged separately.'
const MODULE_OPTIONS: [string, string][] = [['purchase', 'Purchase module']]
const rupees = (value: number) => `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(value)}`
const discountOf = (mrp: number, offer: number) => mrp > 0 && offer <= mrp ? Math.round((mrp - offer) / mrp * 100) : 0
const twoDecimals = (value: string) => /^\d+(\.\d{1,2})?$/.test(value.trim())

type FormValues = { name: string; tagline: string; mrp: string; offerPrice: string; modules: string[]; features: string; priceNote: string; sortOrder: string; active: boolean }

const toForm = (plan?: Plan): FormValues => ({ name: plan?.name ?? '', tagline: plan?.tagline ?? '', mrp: plan ? String(plan.mrp) : '', offerPrice: plan ? String(plan.offerPrice) : '', modules: plan?.modules ?? [], features: (plan?.features ?? []).join('\n'), priceNote: plan?.priceNote ?? '', sortOrder: String(plan?.sortOrder ?? 0), active: plan?.active ?? true })

function validate(values: FormValues): { errors: Record<string, string>; input?: PlanInput } {
  const errors: Record<string, string> = {}
  const name = values.name.trim(), features = values.features.split('\n').map((line) => line.trim()).filter(Boolean)
  if (!name || name.length > 30) errors.name = 'Enter a plan name of 1 to 30 characters.'
  if (values.tagline.trim().length > 160) errors.tagline = 'Keep the tagline within 160 characters.'
  const mrp = Number(values.mrp), offer = Number(values.offerPrice)
  if (!twoDecimals(values.mrp) || mrp > 1_000_000) errors.mrp = 'Enter an MRP from 0 to 10,00,000 with at most 2 decimals.'
  if (!twoDecimals(values.offerPrice) || offer > 1_000_000) errors.offerPrice = 'Enter an offer price from 0 to 10,00,000 with at most 2 decimals.'
  else if (!errors.mrp && offer > mrp) errors.offerPrice = 'The offer price cannot be higher than the MRP.'
  if (features.length > 20) errors.features = 'Add at most 20 features, one per line.'
  else if (features.some((line) => line.length > 120)) errors.features = 'Keep each feature within 120 characters.'
  if (values.priceNote.trim().length > 255) errors.priceNote = 'Keep the price note within 255 characters.'
  const order = Number(values.sortOrder)
  if (!/^\d+$/.test(values.sortOrder.trim()) || order > 999) errors.sortOrder = 'Enter a whole number from 0 to 999.'
  if (Object.keys(errors).length) return { errors }
  return { errors, input: { name, tagline: values.tagline.trim(), mrp, offerPrice: offer, modules: values.modules, features, priceNote: values.priceNote.trim(), sortOrder: order, active: values.active } }
}

export function PlansPage() {
  const [plans, setPlans] = useState<Plan[]>(), [error, setError] = useState(''), [notice, setNotice] = useState(''), [editing, setEditing] = useState<Plan | 'new' | null>(null), [removing, setRemoving] = useState<Plan | null>(null)
  const load = useCallback(async () => { try { setPlans(await api.plans()); setError('') } catch (reason) { setError((reason as Error).message) } }, [])
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer) }, [load])
  return <>
    <PageHeader eyebrow="Platform setup" title="Plans" description="Subscription plans, monthly prices and the modules each plan unlocks. A client's plan decides what its store can use." actions={<button className="button primary" onClick={() => { setNotice(''); setEditing('new') }}>+ Add plan</button>}/>
    {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
    <section className="panel table-panel"><div className="table-wrap"><table><thead><tr><th>Plan</th><th>Price per month</th><th>Discount</th><th>Modules</th><th>Clients</th><th>Status</th><th>Order</th><th className="actions-col">Actions</th></tr></thead><tbody>
      {(plans ?? []).map((plan) => <tr key={plan.id}><td><strong>{plan.name}</strong>{plan.tagline && <small>{plan.tagline}</small>}</td><td><span className="plan-mrp">{rupees(plan.mrp)}</span><strong>{rupees(plan.offerPrice)}</strong></td><td>{plan.discountPercent}% off</td><td>{plan.moduleLabels.length ? plan.moduleLabels.join(', ') : '—'}</td><td>{plan.clients}</td><td><span className={`status ${plan.active ? 'active' : 'inactive'}`}><i/>{plan.active ? 'Active' : 'Inactive'}</span></td><td>{plan.sortOrder}</td><td className="row-actions"><button onClick={() => { setNotice(''); setEditing(plan) }}>Edit</button><button className="danger-link" onClick={() => setRemoving(plan)}>Delete</button></td></tr>)}
    </tbody></table>{plans && plans.length === 0 && <Empty title="No plans yet" text="Add a plan to start assigning it to clients."/>}{!plans && !error && <div className="loading-bar">Loading plans…</div>}</div></section>
    {editing && <PlanForm plan={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={(message) => { setEditing(null); setNotice(message); void load() }}/>}
    {removing && <DeletePlan plan={removing} onClose={() => setRemoving(null)} onDeleted={() => { setRemoving(null); setNotice('Plan deleted.'); void load() }}/>}
  </>
}

function PlanForm({ plan, onClose, onSaved }: { plan?: Plan; onClose: () => void; onSaved: (message: string) => void }) {
  const [values, setValues] = useState(() => toForm(plan)), [errors, setErrors] = useState<Record<string, string>>({}), [error, setError] = useState(''), [saving, setSaving] = useState(false)
  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => { setValues((current) => ({ ...current, [key]: value })); setErrors((current) => { const next = { ...current }; delete next[key]; return next }); setError('') }
  const mrp = Number(values.mrp), offer = Number(values.offerPrice), priced = values.offerPrice.trim() !== '' && values.mrp.trim() !== '' && offer <= mrp
  const text = (key: 'name' | 'tagline' | 'mrp' | 'offerPrice' | 'sortOrder', label: string, required: boolean, type = 'text', help?: string) => <label><FieldLabel required={required}>{label}</FieldLabel><input type={type} inputMode={type === 'number' ? 'decimal' : undefined} min={type === 'number' ? 0 : undefined} step={type === 'number' ? 'any' : undefined} value={values[key]} aria-invalid={Boolean(errors[key])} onChange={(e) => set(key, e.target.value)}/>{help && <small>{help}</small>}{errors[key] && <small className="field-error">{errors[key]}</small>}</label>
  async function submit(event: FormEvent) {
    event.preventDefault()
    const result = validate(values)
    if (!result.input) { setErrors(result.errors); setError('Correct the fields below, then save again.'); return }
    setSaving(true); setError('')
    try { await api.savePlan(result.input, plan?.id); onSaved(plan ? 'Plan updated.' : 'Plan added.') } catch (reason) { setError((reason as Error).message) } finally { setSaving(false) }
  }
  return <Modal title={`${plan ? 'Edit' : 'Add'} plan`} onClose={onClose}><form className="client-form" noValidate onSubmit={submit}>
    {error && <div className="alert error" role="alert">{error}</div>}
    <div className="form-grid">
      {text('name', 'Plan name', true)}{text('sortOrder', 'Display order', true, 'number', 'Lower numbers are shown first.')}
      <label className="span-2"><FieldLabel>Tagline</FieldLabel><input value={values.tagline} aria-invalid={Boolean(errors.tagline)} onChange={(e) => set('tagline', e.target.value)}/>{errors.tagline && <small className="field-error">{errors.tagline}</small>}</label>
      {text('mrp', 'MRP per month (₹)', true, 'number')}{text('offerPrice', 'Offer price per month (₹)', true, 'number')}
      {priced && <p className="plan-preview span-2"><s>{rupees(mrp)}</s> <strong>{rupees(offer)}/month</strong> · {discountOf(mrp, offer)}% off</p>}
      <div className="span-2"><FieldLabel>Modules</FieldLabel>{MODULE_OPTIONS.map(([key, label]) => <label className="checkbox-row" key={key}><input type="checkbox" checked={values.modules.includes(key)} onChange={(e) => set('modules', e.target.checked ? [...values.modules, key] : values.modules.filter((item) => item !== key))}/> {label}</label>)}</div>
      <label className="span-2"><FieldLabel>Features</FieldLabel><textarea rows={5} placeholder="One feature per line" value={values.features} aria-invalid={Boolean(errors.features)} onChange={(e) => set('features', e.target.value)}/><small>One per line, up to 20 lines of 120 characters.</small>{errors.features && <small className="field-error">{errors.features}</small>}</label>
      <label className="span-2"><FieldLabel>Price note</FieldLabel><input placeholder={PRICE_NOTE_HINT} value={values.priceNote} aria-invalid={Boolean(errors.priceNote)} onChange={(e) => set('priceNote', e.target.value)}/>{errors.priceNote && <small className="field-error">{errors.priceNote}</small>}</label>
      <label className="checkbox-row"><input type="checkbox" checked={values.active} onChange={(e) => set('active', e.target.checked)}/> Active (available for sale)</label>
    </div>
    <div className="form-actions"><button type="button" className="button ghost" onClick={onClose}>Cancel</button><button className="button primary" disabled={saving}>{saving ? 'Saving…' : plan ? 'Save plan' : 'Add plan'}</button></div>
  </form></Modal>
}

function DeletePlan({ plan, onClose, onDeleted }: { plan: Plan; onClose: () => void; onDeleted: () => void }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function remove() { setBusy(true); setError(''); try { await api.deletePlan(plan.id); onDeleted() } catch (reason) { setError((reason as Error).message) } finally { setBusy(false) } }
  return <Modal title="Delete plan" onClose={onClose}><div className="plan-confirm">
    {error && <div className="alert error" role="alert">{error}</div>}
    <p>Delete the <strong>{plan.name}</strong> plan? {plan.clients > 0 ? `${plan.clients} client${plan.clients === 1 ? ' is' : 's are'} on it, so the server may refuse; mark it inactive instead to stop new sales.` : 'This cannot be undone.'}</p>
    <div className="form-actions"><button type="button" className="button ghost" onClick={onClose}>Cancel</button><button className="button ghost danger-link" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting…' : 'Delete plan'}</button></div>
  </div></Modal>
}
