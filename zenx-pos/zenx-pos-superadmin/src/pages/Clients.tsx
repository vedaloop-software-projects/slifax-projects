import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, assetUrl } from '../api'
import type { ListResult, Row } from '../model'
import { Empty, FieldLabel, Modal, PageHeader, Status } from '../ui'
import { Pagination } from './Resources'
import { ClientSessionsModal, DayCloseModal } from './Platform'
import { ClientWhatsAppModal } from './WhatsApp'
import { ClientAiModal, ClientPurchaseModal, ClientRetailZenxModal } from './ClientAddons'
import { clientFieldLabels, clientNativeError, clientPasswordHelp, mapClientFieldErrors, planSubscriptionAmount, validateClientForm, type ClientFieldErrors } from '../client-form-validation'

type Mode = 'clients' | 'contracts'
type Lookups = Awaited<ReturnType<typeof api.prerequisites>>

const money = (value: unknown) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(value) || 0)
const iso = (value: unknown) => value ? String(value).slice(0, 10) : ''
const displayDate = (value: unknown) => { const date = iso(value); if (!date) return '—'; const [y, m, d] = date.split('-'); return `${d}-${m}-${y}` }
const apiDate = (value: string) => { const [y, m, d] = value.split('-'); return `${d}-${m}-${y}` }
const total = (amount: unknown, discountType: unknown, discountValue: unknown, gst: unknown) => { const base = Math.max(0, Number(amount) || 0), discount = Number(discountType) === 1 ? Number(discountValue) || 0 : Number(discountType) === 2 ? base * (Number(discountValue) || 0) / 100 : 0, taxable = Math.max(0, base - discount), gstValue = taxable * (Number(gst) || 0) / 100; return { gstValue, final: taxable + gstValue } }
const featurePayload = (features: (Row & { subFeatures?: Row[] })[], selected: string[]) => { const validSubs = new Set(features.flatMap((feature) => (feature.subFeatures ?? []).map((sub) => String(sub.id)))), subFeatures = selected.filter((value) => value.startsWith('s:') && validSubs.has(value.slice(2))).map((value) => Number(value.slice(2))), parents = features.filter((feature) => selected.includes(`f:${feature.id}`) || (feature.subFeatures ?? []).some((sub) => subFeatures.includes(Number(sub.id)))).map((feature) => Number(feature.id)); return { features: [...new Set(parents)], sub_features: [...new Set(subFeatures)] } }

export function ClientsPage({ mode = 'clients', navigate }: { mode?: Mode; navigate: (route: string) => void }) {
  const [result, setResult] = useState<ListResult>({ data: [], meta: { total: 0, pageSize: 25 } }), [lookups, setLookups] = useState<Lookups>()
  const [search, setSearch] = useState(''), [status, setStatus] = useState(''), [businessType, setBusinessType] = useState(''), [duration, setDuration] = useState(''), [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [editing, setEditing] = useState<Row | 'new' | null>(null), [featuresFor, setFeaturesFor] = useState<Row | null>(null), [paymentsFor, setPaymentsFor] = useState<Row | null>(null), [dayCloseFor, setDayCloseFor] = useState<Row | null>(null), [sessionsFor, setSessionsFor] = useState<Row | null>(null), [whatsappFor, setWhatsappFor] = useState<Row | null>(null), [aiFor, setAiFor] = useState<Row | null>(null), [purchaseFor, setPurchaseFor] = useState<Row | null>(null), [retailZenxFor, setRetailZenxFor] = useState<Row | null>(null)
  const contracts = mode === 'contracts'
  const load = useCallback(async () => { setLoading(true); try { setResult(await api.listClients({ search_str: search, status, business_type: businessType, amc_type: duration, page }, contracts)); setError('') } catch (reason) { setError((reason as Error).message) } finally { setLoading(false) } }, [search, status, businessType, duration, page, contracts])
  useEffect(() => { void api.prerequisites().then(setLookups).catch((reason) => setError((reason as Error).message)) }, [])
  useEffect(() => { const timer = setTimeout(() => void load(), search ? 250 : 0); return () => clearTimeout(timer) }, [load, search])
  async function edit(row: Row) { try { setEditing(await api.getClient(row.id)) } catch (reason) { setError((reason as Error).message) } }
  async function remove(row: Row) { if (!confirm(`Delete ${String(row.business_name)} and disable its users?`)) return; try { await api.deleteClient(row.id); await load() } catch (reason) { setError((reason as Error).message) } }
  function reset() { const alreadyClear = !search && !status && !businessType && !duration && page === 1; setSearch(''); setStatus(''); setBusinessType(''); setDuration(''); setPage(1); if (alreadyClear) void load() }
  const titles = { clients: ['Client Management', 'Onboard businesses, assign platform access and maintain client accounts.'], contracts: ['Contract Details', 'Track installation and subscription commitments, balances and renewals.'] } as const
  return <>
    <PageHeader eyebrow="Client operations" title={titles[mode][0]} description={titles[mode][1]} actions={mode !== 'contracts' ? <button className="button primary" onClick={() => setEditing('new')}>+ Onboard client</button> : undefined}/>
    {error && <div className="alert error">{error}</div>}
    <section className="panel table-panel"><div className="filters"><div className="search"><span>⌕</span><input placeholder="Business, contact, mobile or email" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1) }}/></div>{mode !== 'contracts' && <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }}><option value="">All statuses</option><option value="1">Active</option><option value="0">Inactive</option></select>}<select value={businessType} onChange={(e) => { setBusinessType(e.target.value); setPage(1) }}><option value="">All business types</option>{lookups?.businessTypes.map((item) => <option key={item.id} value={item.id}>{String(item.display_name ?? item.business_type)}</option>)}</select>{contracts && <select value={duration} onChange={(e) => { setDuration(e.target.value); setPage(1) }}><option value="">All subscriptions</option><option value="1">Quarterly</option><option value="2">Half yearly</option><option value="3">Yearly</option></select>}<button className="button ghost" onClick={reset}>↻ Reset</button></div>
      <div className="table-wrap"><table><thead><tr><th>Business</th><th>Contact</th><th>Contract</th><th>{contracts ? 'Subscription' : 'Location'}</th><th>{contracts ? 'Balance' : 'Status'}</th><th className="actions-col">Actions</th></tr></thead><tbody>{result.data.map((row) => <tr key={row.id}><td><button className="business-link" onClick={() => navigate(`client/${row.id}`)}>{String(row.business_name ?? 'Unnamed client')}</button><small>{businessTypeName(row, lookups)}</small></td><td>{String(row.contact_person ?? '—')}<small>{String(row.mobile ?? row.email ?? '')}</small></td><td>{displayDate(row.start_date)} <span className="muted">→</span> {displayDate(row.end_date)}<small>{money(row.final_amount)}</small></td><td>{contracts ? subscriptionLabel(row.subscription_duration) : [row.city, stateName(row, lookups)].filter(Boolean).join(', ') || '—'}</td><td>{contracts ? money(Math.max(0, Number(row.subscription_final_amount ?? 0) - Number(row.paid_amount ?? 0))) : <><Status value={row.status}/><small>{userUsage(row)}</small></>}</td><td className="row-actions">{contracts ? <button onClick={() => setPaymentsFor(row)}>Payments</button> : <><button onClick={() => void edit(row)}>Edit</button><button onClick={() => setFeaturesFor(row)}>Features</button><button onClick={() => setDayCloseFor(row)}>Day Close</button><button onClick={() => setSessionsFor(row)}>Logins</button><button onClick={() => setWhatsappFor(row)}>WhatsApp</button><button onClick={() => setAiFor(row)}>AI</button><button onClick={() => setPurchaseFor(row)}>Purchase</button><button onClick={() => setRetailZenxFor(row)}>RetailZenx</button><button className="danger-link" onClick={() => void remove(row)}>Delete</button></>}</td></tr>)}</tbody></table>{!loading && result.data.length === 0 && <Empty title="No clients found" text="Try another filter or onboard the first client."/>}{loading && <div className="loading-bar">Loading clients…</div>}</div><Pagination page={page} total={result.meta.total} pageSize={result.meta.pageSize} onPage={setPage}/></section>
    {editing && lookups && <ClientForm row={editing === 'new' ? undefined : editing} lookups={lookups} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }}/>} 
    {featuresFor && <FeatureForm client={featuresFor} onClose={() => setFeaturesFor(null)}/>} 
    {paymentsFor && <Payments client={paymentsFor} onClose={() => setPaymentsFor(null)} onSaved={load}/>} 
    {dayCloseFor && <DayCloseModal clientId={String(dayCloseFor.id)} businessName={String(dayCloseFor.business_name ?? '')} onClose={() => setDayCloseFor(null)}/>}
    {whatsappFor && <ClientWhatsAppModal clientId={String(whatsappFor.id)} businessName={String(whatsappFor.business_name ?? '')} onClose={() => setWhatsappFor(null)}/>}
    {aiFor && <ClientAiModal clientId={String(aiFor.id)} businessName={String(aiFor.business_name ?? '')} onClose={() => setAiFor(null)}/>}
    {purchaseFor && <ClientPurchaseModal clientId={String(purchaseFor.id)} businessName={String(purchaseFor.business_name ?? '')} onClose={() => setPurchaseFor(null)}/>}
    {retailZenxFor && <ClientRetailZenxModal clientId={String(retailZenxFor.id)} businessName={String(retailZenxFor.business_name ?? '')} onClose={() => setRetailZenxFor(null)}/>}
    {sessionsFor && <ClientSessionsModal clientId={String(sessionsFor.id)} onClose={() => setSessionsFor(null)}/>}
  </>
}

export function ClientForm({ row, lookups, onClose, onSaved, prefill }: { row?: Row; lookups: Lookups; onClose: () => void; onSaved: (id?: string) => void; prefill?: Record<string, unknown> }) {
  const initial = useMemo(() => ({
    business_name: row?.business_name ?? '', business_type_id: row?.business_type_id ?? '', email: row?.email ?? '', contact_person_name: row?.contact_person ?? '', mobile: row?.mobile ?? '', alternate_mobile: row?.alternate_mobile ?? '', state_id: row?.state_id ?? '', city: row?.city ?? '', pincode: row?.pincode || '', website_url: row?.website_url ?? '', address: row?.address ?? '', gst_number: row?.gst_number ?? '', gst_code: row?.gst_code ?? '', pan_number: row?.pan_number ?? '', fssai_number: row?.fssai_number ?? '', license_number: row?.trade_license_number ?? '', amount: row?.amount ?? 0, discount_type: row?.discount_type ?? 0, discount_value: row?.discount_value ?? 0, gst: row?.gst ?? 18, start_date: iso(row?.start_date), end_date: iso(row?.end_date), subscription_duration: row?.subscription_duration ?? 3, plan_id: row?.plan_id != null && row.plan_id !== '' ? Number(row.plan_id) : '', subscription_amount: row?.subscription_amount ?? 0, subscription_discount_type: row?.subscription_discount_type ?? 0, subscription_discount_value: row?.subscription_discount_value ?? 0, subscription_gst: row?.subscription_gst ?? 18, status: row?.status ?? 1, max_users: row?.max_users ?? '', whatsapp_enabled: row ? Number(row.whatsapp_enabled ?? 1) : 1, whatsapp_monthly_quota: row?.whatsapp_monthly_quota ?? '', ai_daily_credits: row?.ai_daily_credits ?? '', whatsapp_price: row?.whatsapp_price_paise != null && row.whatsapp_price_paise !== '' ? (Number(row.whatsapp_price_paise) / 100).toFixed(2) : '', password: '', installation_paid_amount: '', installation_payment_mode: 1, installation_reference_number: '', installation_payment_date: '', subscription_paid_amount: '', subscription_payment_mode: 1, subscription_reference_number: '', subscription_payment_date: '',
    ...(row ? {} : prefill ?? {}),
  }), [row, prefill])
  const [values, setValues] = useState<Record<string, unknown>>(initial), [selected, setSelected] = useState<string[]>([]), [accessFeatures, setAccessFeatures] = useState(lookups.features), [logo, setLogo] = useState<File>(), [error, setError] = useState(''), [saving, setSaving] = useState(false), [accessReady, setAccessReady] = useState(!row)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const formRef = useRef<HTMLFormElement>(null)
  const summaryRef = useRef<HTMLDivElement>(null)
  const logoPreview = useMemo(() => logo ? URL.createObjectURL(logo) : row?.logo ? assetUrl(String(row.logo)) : '', [logo, row])
  useEffect(() => () => { if (logo) URL.revokeObjectURL(logoPreview) }, [logo, logoPreview])
  useEffect(() => { if (row) void api.getClientFeatures(row.id).then((data) => { setAccessFeatures(data.features); setSelected(data.clientFeatures.filter((item) => Number(item.status) === 1).map((item) => Number(item.sub_feature_id) > 0 ? `s:${item.sub_feature_id}` : `f:${item.feature_id}`)); setAccessReady(true) }).catch((reason) => setError(`Could not load existing feature access: ${(reason as Error).message}`)) }, [row])
  const set = (key: string, value: unknown) => {
    setValues(current => ({ ...current, [key]: value }))
    setError('')
    setFieldErrors(current => { const next = { ...current }; delete next[key]; if (key === 'mobile') delete next.alternate_mobile; return next })
  }
  function focusField(name: string) {
    const control = formRef.current?.elements.namedItem(name)
    const target = control instanceof HTMLElement ? control : summaryRef.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center' })
  }
  function showErrors(errors: ClientFieldErrors, message: string) {
    const ordered: ClientFieldErrors = {}
    for (const control of Array.from(formRef.current?.elements ?? [])) {
      if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) {
        if (errors[control.name]) ordered[control.name] = errors[control.name]
      }
    }
    Object.assign(ordered, errors)
    setFieldErrors(ordered)
    setError(message)
    requestAnimationFrame(() => focusField(Object.keys(ordered)[0] ?? ''))
  }
  // Only a deliberate change of plan or duration suggests an amount; the admin can still edit it.
  const suggestAmount = (planId: unknown, duration: unknown) => {
    const amount = planSubscriptionAmount(lookups.plans.find((item) => String(item.id) === String(planId))?.offerPrice, duration)
    if (amount !== null) set('subscription_amount', amount)
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!accessReady || saving) return
    const nativeErrors: ClientFieldErrors = {}
    for (const control of Array.from(event.currentTarget.elements)) {
      if ((control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) && control.name && !control.disabled && !control.validity.valid) {
        nativeErrors[control.name] = clientNativeError(control.name, control.validity, control.validationMessage)
      }
    }
    const validation = validateClientForm(values, !row, nativeErrors)
    if (logo && logo.size > 2 * 1024 * 1024) validation.logo = 'Choose a JPEG, PNG or WebP image of 2 MB or smaller.'
    if (Object.keys(validation).length) { showErrors(validation, 'Correct the fields below, then save again.'); return }
    setSaving(true); setError(''); setFieldErrors({})
    const paymentPrefixes: string[] = []
    try {
      const access = featurePayload(accessFeatures, selected)
      const payments = row ? [] : (['installation', 'subscription'] as const).flatMap(prefix => {
        const amount = Number(values[`${prefix}_paid_amount`])
        if (!amount) return []
        paymentPrefixes.push(prefix)
        return [{ paid_amount: amount, payment_mode: Number(values[`${prefix}_payment_mode`]), reference_number: String(values[`${prefix}_reference_number`] ?? '').trim() || null, payment_date: apiDate(String(values[`${prefix}_payment_date`])), payment_type: prefix === 'installation' ? 1 : 2 }]
      })
      const body: Record<string, unknown> = { ...values, start_date: apiDate(String(values.start_date)), end_date: apiDate(String(values.end_date)), ...access, ...(payments.length ? { initial_payments: payments } : {}) }
      for (const key of Object.keys(body)) if (key.startsWith('installation_') || key.startsWith('subscription_payment_') || key === 'subscription_paid_amount' || key === 'subscription_reference_number') delete body[key]
      for (const key of ['alternate_mobile', 'website_url', 'gst_number', 'pan_number', 'fssai_number', 'license_number']) if (!String(body[key] ?? '').trim()) body[key] = null
      if (!String(body.gst_code ?? '').trim()) body.gst_code = null
      body.max_users = String(body.max_users ?? '').trim() ? Number(body.max_users) : null
      // Blank price is sent as '' so the client follows the platform default price.
      body.whatsapp_enabled = Number(body.whatsapp_enabled) === 1 ? 1 : 0
      // Blank free messages and AI credits follow the platform defaults.
      body.whatsapp_monthly_quota = String(body.whatsapp_monthly_quota ?? '').trim() ? Number(body.whatsapp_monthly_quota) : ''
      body.ai_daily_credits = String(body.ai_daily_credits ?? '').trim() ? Number(body.ai_daily_credits) : ''
      body.whatsapp_price = String(body.whatsapp_price ?? '').trim()
      if (row && !body.password) delete body.password
      body.plan_id = body.plan_id ? Number(body.plan_id) : ''
      const saved = await api.saveClient(body, row?.id, logo)
      onSaved(saved?.data?.id)
    } catch (reason) {
      showErrors(reason instanceof ApiError ? mapClientFieldErrors(reason.fieldErrors, paymentPrefixes) : {}, (reason as Error).message)
    } finally { setSaving(false) }
  }
  const field = (key: string, label: string, type = 'text', required = false) => {
    const passwordField = type === 'password', phoneField = type === 'tel', postalField = key === 'pincode'
    const help = passwordField ? clientPasswordHelp : key === 'alternate_mobile' ? 'Use a different number, or leave this optional field blank.' : key === 'max_users' ? 'Active staff logins this client can create, including the admin. Leave blank for unlimited.' : key === 'whatsapp_monthly_quota' ? 'Included free every calendar month in the store\'s time zone. 0 = every message is paid.' : key === 'whatsapp_price' ? 'Charged for each message beyond the free quota. Leave blank for the platform default.' : undefined
    return <label className="client-field" htmlFor={`client-${key}`}><FieldLabel required={required}>{label}</FieldLabel><input
      id={`client-${key}`} name={key} type={type} required={required}
      value={String(values[key] ?? '')}
      minLength={passwordField ? 10 : phoneField ? 10 : undefined}
      maxLength={passwordField ? 128 : phoneField ? 10 : undefined}
      min={postalField ? 100000 : key === 'max_users' ? 1 : key === 'whatsapp_price' ? 0.01 : type === 'number' ? 0 : undefined}
      max={postalField ? 999999 : key === 'gst_code' ? 99 : key === 'gst' || key === 'subscription_gst' || key === 'whatsapp_price' ? 100 : key === 'whatsapp_monthly_quota' ? 1000000 : key === 'ai_daily_credits' ? 10000 : undefined}
      step={type === 'number' ? postalField || key === 'gst_code' || key === 'max_users' || key === 'whatsapp_monthly_quota' || key === 'ai_daily_credits' ? '1' : key === 'whatsapp_price' ? '0.01' : 'any' : undefined}
      pattern={passwordField ? '(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[^A-Za-z0-9]).{10,128}' : phoneField ? '[6-9][0-9]{9}' : undefined}
      title={help ?? (phoneField ? 'Enter a 10-digit Indian mobile number.' : undefined)}
      autoComplete={passwordField ? 'new-password' : undefined}
      aria-invalid={Boolean(fieldErrors[key])}
      aria-describedby={[help ? `client-${key}-help` : '', fieldErrors[key] ? `client-${key}-error` : ''].filter(Boolean).join(' ') || undefined}
      onChange={e => set(key, type === 'number' && e.target.value !== '' && key !== 'whatsapp_price' ? Number(e.target.value) : e.target.value)}
    />{help && <small className="client-field-help" id={`client-${key}-help`}>{help}</small>}{<ClientFieldError name={key} message={fieldErrors[key]}/>}</label>
  }

  const installation = total(values.amount, values.discount_type, values.discount_value, values.gst), subscription = total(values.subscription_amount, values.subscription_discount_type, values.subscription_discount_value, values.subscription_gst)
  return <Modal title={`${row ? 'Edit' : 'Onboard'} client`} onClose={onClose} wide><form ref={formRef} className="client-form" noValidate onSubmit={submit}>
    {(error || Object.keys(fieldErrors).length > 0) && <div ref={summaryRef} className="client-error-summary" role="alert" tabIndex={-1} aria-labelledby="client-error-heading">
      <strong id="client-error-heading">{Object.keys(fieldErrors).length ? `Check ${Object.keys(fieldErrors).length} ${Object.keys(fieldErrors).length === 1 ? 'field' : 'fields'} before saving` : 'Client could not be saved'}</strong>
      <p>{Object.keys(fieldErrors).length ? 'Your entries are still here. Select an error to go to its field.' : error}</p>
      {Object.keys(fieldErrors).length > 0 && <ul>{Object.entries(fieldErrors).map(([name, message]) => <li key={name}><button type="button" onClick={() => focusField(name)}><b>{clientFieldLabels[name] ?? name.replaceAll('_', ' ')}</b>: {message}</button></li>)}</ul>}
    </div>}
<div className="form-section"><h3>Business profile</h3><p className="section-help"><span className="required-mark">*</span> Required fields are marked in red. Every field marked optional can be left blank.</p><div className="form-grid">{field('business_name', 'Business name', 'text', true)}<label><FieldLabel required>Business type</FieldLabel><select id="client-business_type_id" name="business_type_id" required aria-describedby={fieldErrors.business_type_id ? 'client-business_type_id-error' : undefined} aria-invalid={Boolean(fieldErrors.business_type_id)} value={String(values.business_type_id)} onChange={(e) => set('business_type_id', Number(e.target.value))}><option value="">Choose type</option>{lookups.businessTypes.map((item) => <option key={item.id} value={item.id}>{String(item.business_type ?? item.display_name)}</option>)}</select><ClientFieldError name="business_type_id" message={fieldErrors.business_type_id}/></label>{field('contact_person_name', 'Contact person', 'text', true)}{field('email', 'Email', 'email', true)}{field('mobile', 'Mobile', 'tel', true)}{field('alternate_mobile', 'Alternate mobile', 'tel')}<label><FieldLabel required>State</FieldLabel><select id="client-state_id" name="state_id" required aria-describedby={fieldErrors.state_id ? 'client-state_id-error' : undefined} aria-invalid={Boolean(fieldErrors.state_id)} value={String(values.state_id)} onChange={(e) => set('state_id', Number(e.target.value))}><option value="">Choose state</option>{lookups.states.map((item) => <option key={item.id} value={item.id}>{String(item.state_name ?? item.name)}</option>)}</select><ClientFieldError name="state_id" message={fieldErrors.state_id}/></label>{field('city', 'City', 'text', true)}{field('pincode', 'Pincode', 'number')}{field('website_url', 'Website', 'url')}<label className="span-2"><FieldLabel required>Address</FieldLabel><textarea id="client-address" name="address" required aria-describedby={fieldErrors.address ? 'client-address-error' : undefined} aria-invalid={Boolean(fieldErrors.address)} value={String(values.address)} onChange={(e) => set('address', e.target.value)}/><ClientFieldError name="address" message={fieldErrors.address}/></label><label className="span-2"><FieldLabel>Business logo</FieldLabel><div className="logo-upload">{logoPreview ? <img src={logoPreview} alt="Business logo preview"/> : <div className="logo-placeholder">Logo preview</div>}<div><input id="client-logo" name="logo" type="file" aria-invalid={Boolean(fieldErrors.logo)} aria-describedby={fieldErrors.logo ? 'client-logo-error' : undefined} accept="image/jpeg,image/png,image/webp" onChange={e => { setLogo(e.target.files?.[0]); setFieldErrors(current => { const next = { ...current }; delete next.logo; return next }) }}/><ClientFieldError name="logo" message={fieldErrors.logo}/><small>JPEG, PNG or WebP, up to 2 MB{row?.logo ? ' · uploading replaces the current logo' : ''}</small></div></div></label></div></div>
    <div className="form-section"><h3>Tax & licences</h3><div className="form-grid">{field('gst_number', 'GST number')}{field('gst_code', 'GST state code', 'number')}{field('pan_number', 'PAN')}{field('fssai_number', 'FSSAI number')}{field('license_number', 'Trade licence')}</div></div>
    <div className="form-section"><h3>Installation & subscription</h3><div className="form-grid thirds">{field('amount', 'Installation amount', 'number', true)}<DiscountSelect label="Installation discount type" name="discount_type" value={values.discount_type} set={set}/>{field('discount_value', 'Installation discount value', 'number')}{field('gst', 'Installation GST %', 'number', true)}<Calculated label="Installation GST value" value={installation.gstValue}/><Calculated label="Installation final amount" value={installation.final}/>{field('start_date', 'Start date', 'date', true)}{field('end_date', 'End date', 'date', true)}<label><FieldLabel required>Subscription duration</FieldLabel><select id="client-subscription_duration" name="subscription_duration" required aria-describedby={fieldErrors.subscription_duration ? 'client-subscription_duration-error' : undefined} aria-invalid={Boolean(fieldErrors.subscription_duration)} value={String(values.subscription_duration)} onChange={(e) => { set('subscription_duration', Number(e.target.value)); suggestAmount(values.plan_id, e.target.value) }}><option value="1">Quarterly</option><option value="2">Half yearly</option><option value="3">Yearly</option></select><ClientFieldError name="subscription_duration" message={fieldErrors.subscription_duration}/></label><label><FieldLabel required={!row}>Plan</FieldLabel><select id="client-plan_id" name="plan_id" required={!row} aria-describedby={fieldErrors.plan_id ? 'client-plan_id-error' : undefined} aria-invalid={Boolean(fieldErrors.plan_id)} value={String(values.plan_id)} onChange={(e) => { set('plan_id', e.target.value === '' ? '' : Number(e.target.value)); suggestAmount(e.target.value, values.subscription_duration) }}><option value="">Choose plan</option>{lookups.plans.map((item) => <option key={item.id} value={item.id}>{item.name} · ₹{item.offerPrice}/month{item.active ? '' : ' (off sale)'}</option>)}</select><ClientFieldError name="plan_id" message={fieldErrors.plan_id}/></label>{field('subscription_amount', 'Subscription amount', 'number', true)}<DiscountSelect label="Subscription discount type" name="subscription_discount_type" value={values.subscription_discount_type} set={set}/>{field('subscription_discount_value', 'Subscription discount value', 'number')}{field('subscription_gst', 'Subscription GST %', 'number', true)}<Calculated label="Subscription GST value" value={subscription.gstValue}/><Calculated label="Subscription final amount" value={subscription.final}/><label><FieldLabel required>Status</FieldLabel><select id="client-status" name="status" required aria-describedby={fieldErrors.status ? 'client-status-error' : undefined} aria-invalid={Boolean(fieldErrors.status)} value={String(values.status)} onChange={(e) => set('status', Number(e.target.value))}><option value="1">Active</option><option value="0">Inactive</option></select><ClientFieldError name="status" message={fieldErrors.status}/></label></div></div>
    {!row && <div className="form-section"><h3>Initial payments</h3><p className="section-help">Both payments are optional. Enter an amount to record the payment during onboarding; its mode and date then become required.</p><div className="form-grid thirds"><InitialPayment prefix="installation" label="Installation" values={values} set={set} fieldErrors={fieldErrors}/><InitialPayment prefix="subscription" label="Subscription" values={values} set={set} fieldErrors={fieldErrors}/></div></div>}
    <div className="form-section"><h3>Feature access</h3><p className="section-help">Optional — select only the capabilities this client can use.</p>{accessReady ? <FeatureChecks features={accessFeatures} selected={selected} setSelected={setSelected}/> : <div className="loading-bar">Loading existing access…</div>}</div>
    <div className="form-section"><h3>WhatsApp & ZenxPOS AI</h3><p className="section-help">Customers receive messages from the ZenxPOS WhatsApp number with this store's name. Messages beyond the free monthly quota cost the price per message, paid from the store's WhatsApp wallet or online at send time. Leave free messages, price or AI credits blank to follow Platform Settings.</p><div className="form-grid thirds"><label className="checkbox-row" htmlFor="client-whatsapp_enabled"><input id="client-whatsapp_enabled" name="whatsapp_enabled" type="checkbox" checked={Number(values.whatsapp_enabled) === 1} onChange={e => set('whatsapp_enabled', e.target.checked ? 1 : 0)}/> WhatsApp messaging enabled</label>{field('whatsapp_monthly_quota', 'Free messages per month', 'number')}{field('whatsapp_price', 'Price per extra message (₹)', 'number')}{field('ai_daily_credits', 'ZenxPOS AI credits per day', 'number')}</div></div>
    <div className="form-section"><h3>Client administrator</h3><div className="form-grid">{field('password', row ? 'New password' : 'Admin password', 'password', !row)}{field('max_users', 'Users allowed', 'number')}</div></div>
    <div className="form-actions sticky"><button type="button" className="button ghost" onClick={onClose}>Cancel</button><button className="button primary" disabled={saving || !accessReady}>{saving ? 'Saving client…' : row ? 'Save client' : 'Onboard client'}</button></div></form></Modal>
}

// "3 / 5 users" — active staff logins against the client's limit (blank limit = unlimited).
function userUsage(row: Record<string, unknown>) {
  const used = Number(row.active_user_count ?? 0), max = row.max_users == null ? null : Number(row.max_users)
  return max === null ? `${used} users · no limit` : `${used} / ${max} users${used >= max ? ' · full' : ''}`
}

function DiscountSelect({ label, name, value, set }: { label: string; name: string; value: unknown; set: (key: string, value: unknown) => void }) { return <label><FieldLabel>{label}</FieldLabel><select value={String(value)} onChange={(e) => set(name, Number(e.target.value))}><option value="0">None</option><option value="1">Fixed amount</option><option value="2">Percentage</option></select></label> }
function Calculated({ label, value }: { label: string; value: number }) { return <label className="calculated-field"><FieldLabel>{label}</FieldLabel><input readOnly value={value.toFixed(2)}/></label> }
function ClientFieldError({ name, message }: { name: string; message?: string }) {
  return message ? <small className="field-error" id={`client-${name}-error`}><span aria-hidden="true">!</span><span>{message}</span></small> : null
}
function InitialPayment({ prefix, label, values, set, fieldErrors }: { prefix: 'installation' | 'subscription'; label: string; values: Record<string, unknown>; set: (key: string, value: unknown) => void; fieldErrors: ClientFieldErrors }) {
  const hasAmount = Number(values[`${prefix}_paid_amount`]) > 0, mode = Number(values[`${prefix}_payment_mode`])
  const attributes = (field: string) => { const name = `${prefix}_${field}`; return { id: `client-${name}`, name, 'aria-invalid': Boolean(fieldErrors[name]), 'aria-describedby': fieldErrors[name] ? `client-${name}-error` : undefined } }
  return <>
    <label><FieldLabel>{label} paid amount</FieldLabel><input {...attributes('paid_amount')} type="number" min="0" step="0.01" value={String(values[`${prefix}_paid_amount`] ?? '')} onChange={e => set(`${prefix}_paid_amount`, e.target.value)}/><ClientFieldError name={`${prefix}_paid_amount`} message={fieldErrors[`${prefix}_paid_amount`]}/></label>
    <label><FieldLabel required={hasAmount}>{label} payment mode</FieldLabel><select {...attributes('payment_mode')} required={hasAmount} value={String(mode)} onChange={e => set(`${prefix}_payment_mode`, Number(e.target.value))}><option value="1">Cash</option><option value="2">Bank / UPI</option></select><ClientFieldError name={`${prefix}_payment_mode`} message={fieldErrors[`${prefix}_payment_mode`]}/></label>
    <label><FieldLabel required={hasAmount && mode !== 1}>{label} reference</FieldLabel><input {...attributes('reference_number')} required={hasAmount && mode !== 1} value={String(values[`${prefix}_reference_number`] ?? '')} onChange={e => set(`${prefix}_reference_number`, e.target.value)}/><ClientFieldError name={`${prefix}_reference_number`} message={fieldErrors[`${prefix}_reference_number`]}/></label>
    <label><FieldLabel required={hasAmount}>{label} payment date</FieldLabel><input {...attributes('payment_date')} type="date" required={hasAmount} value={String(values[`${prefix}_payment_date`] ?? '')} onChange={e => set(`${prefix}_payment_date`, e.target.value)}/><ClientFieldError name={`${prefix}_payment_date`} message={fieldErrors[`${prefix}_payment_date`]}/></label>
  </>
}

function FeatureChecks({ features, selected, setSelected }: { features: (Row & { subFeatures?: Row[] })[]; selected: string[]; setSelected: (value: string[]) => void }) { const toggle = (value: string) => setSelected(selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value]); return <div className="feature-grid">{features.map((feature) => { const children = feature.subFeatures ?? []; return <article key={feature.id}><strong>{String(feature.feature)}</strong>{children.length ? children.map((sub) => <label key={sub.id}><input type="checkbox" checked={selected.includes(`s:${sub.id}`)} onChange={() => toggle(`s:${sub.id}`)}/>{String(sub.sub_feature)}</label>) : <label><input type="checkbox" checked={selected.includes(`f:${feature.id}`)} onChange={() => toggle(`f:${feature.id}`)}/>Enabled</label>}</article> })}</div> }

function FeatureForm({ client, onClose }: { client: Row; onClose: () => void }) { const [data, setData] = useState<Awaited<ReturnType<typeof api.getClientFeatures>>>(), [selected, setSelected] = useState<string[]>([]), [error, setError] = useState(''), [saving, setSaving] = useState(false); useEffect(() => { void api.getClientFeatures(client.id).then((value) => { setData(value); setSelected(value.clientFeatures.filter((item) => Number(item.status) === 1).map((item) => Number(item.sub_feature_id) > 0 ? `s:${item.sub_feature_id}` : `f:${item.feature_id}`)) }).catch((reason) => setError((reason as Error).message)) }, [client]); async function save() { if (!data) return; setSaving(true); try { const access = featurePayload(data.features, selected); await api.saveClientFeatures(client.id, access.features, access.sub_features); onClose() } catch (reason) { setError((reason as Error).message) } finally { setSaving(false) } } return <Modal title={`Features · ${String(client.business_name)}`} onClose={onClose} wide>{error && <div className="alert error">{error}</div>}{data ? <FeatureChecks features={data.features} selected={selected} setSelected={setSelected}/> : <div className="loading-bar">Loading access…</div>}<div className="form-actions"><button className="button ghost" onClick={onClose}>Cancel</button><button className="button primary" onClick={() => void save()} disabled={saving || !data}>Save access</button></div></Modal> }

function Payments({ client, onClose, onSaved }: { client: Row; onClose: () => void; onSaved: () => Promise<void> }) { const [data, setData] = useState<Record<string, unknown>>(), [form, setForm] = useState({ paid_amount: '', payment_mode: '1', reference_number: '', payment_date: '', payment_type: '2', extend_contract: false }), [error, setError] = useState(''), [saving, setSaving] = useState(false); const load = () => void api.getPayments(client.id).then(setData).catch((reason) => setError((reason as Error).message)); useEffect(load, [client.id]); async function submit(event: FormEvent) { event.preventDefault(); setSaving(true); try { await api.addPayment({ user_id: client.id, paid_amount: Number(form.paid_amount), payment_mode: Number(form.payment_mode), reference_number: form.reference_number || null, payment_date: apiDate(form.payment_date), payment_type: Number(form.payment_type), extend_contract: form.extend_contract ? 1 : 0 }); load(); await onSaved(); setForm({ ...form, paid_amount: '', reference_number: '' }) } catch (reason) { setError((reason as Error).message) } finally { setSaving(false) } } const bank = form.payment_mode !== '1'; return <Modal title={`Payments · ${String(client.business_name)}`} onClose={onClose} wide>{error && <div className="alert error">{error}</div>}<div className="balance-grid"><Balance label="Installation balance" value={data?.softwareBalance}/><Balance label="Subscription balance" value={data?.amcBalance}/><Balance label="Total received" value={Number(data?.softwareReceived ?? 0) + Number(data?.amcReceived ?? 0)}/></div><form className="form-grid payment-form" onSubmit={submit}><label><FieldLabel required>Payment type</FieldLabel><select required value={form.payment_type} onChange={(e) => setForm({ ...form, payment_type: e.target.value })}><option value="1">Installation</option><option value="2">Subscription</option></select></label><label><FieldLabel required>Amount</FieldLabel><input type="number" min="0.01" step="0.01" required value={form.paid_amount} onChange={(e) => setForm({ ...form, paid_amount: e.target.value })}/></label><label><FieldLabel required>Payment mode</FieldLabel><select required value={form.payment_mode} onChange={(e) => setForm({ ...form, payment_mode: e.target.value })}><option value="1">Cash</option><option value="2">Bank / UPI</option></select></label><label><FieldLabel required={bank}>Reference</FieldLabel><input required={bank} value={form.reference_number} onChange={(e) => setForm({ ...form, reference_number: e.target.value })}/></label><label><FieldLabel required>Payment date</FieldLabel><input type="date" required value={form.payment_date} onChange={(e) => setForm({ ...form, payment_date: e.target.value })}/></label><label className="checkbox-row"><input type="checkbox" checked={form.extend_contract} onChange={(e) => setForm({ ...form, extend_contract: e.target.checked })}/> Extend contract <span className="optional-mark">(optional)</span></label><div className="form-actions span-2"><button className="button primary" disabled={saving}>Record payment</button></div></form></Modal> }
function Balance({ label, value }: { label: string; value: unknown }) { return <div><span>{label}</span><strong>{money(value)}</strong></div> }

export function CollectionsPage() {
  const [result, setResult] = useState<ListResult>({ data: [], meta: { total: 0, pageSize: 25 } }), [from, setFrom] = useState(''), [to, setTo] = useState(''), [dates, setDates] = useState({ from: '', to: '' }), [page, setPage] = useState(1), [error, setError] = useState('')
  const load = useCallback(async () => {
    try { setResult(await api.collections({ from_date: dates.from ? apiDate(dates.from) : '', to_date: dates.to ? apiDate(dates.to) : '', page })); setError('') }
    catch (reason) { setError((reason as Error).message) }
  }, [dates, page])
  useEffect(() => {
    let active = true
    api.collections({ from_date: dates.from ? apiDate(dates.from) : '', to_date: dates.to ? apiDate(dates.to) : '', page })
      .then((value) => { if (active) { setResult(value); setError('') } })
      .catch((reason) => { if (active) setError((reason as Error).message) })
    return () => { active = false }
  }, [dates, page])
  const apply = () => { setPage(1); setDates({ from, to }); if (page === 1 && dates.from === from && dates.to === to) void load() }
  const clear = () => { setFrom(''); setTo(''); setPage(1); setDates({ from: '', to: '' }) }
  return <><PageHeader eyebrow="Finance" title="Collection Details" description="Monitor payments received across installation and subscription contracts."/>{error && <div className="alert error">{error}</div>}<section className="metric-grid compact">{[['Today', result.summary?.today], ['Last 7 days', result.summary?.week], ['This month', result.summary?.month], ['This year', result.summary?.year]].map(([label, value]) => <article className="metric" key={label}><span>{label}</span><div className="metric-value small">{money(value)}</div></article>)}</section><section className="panel table-panel"><div className="filters"><label className="date-filter">From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)}/></label><label className="date-filter">To<input type="date" value={to} onChange={(e) => setTo(e.target.value)}/></label><button className="button primary" onClick={apply}>Apply dates</button><button className="button ghost" onClick={clear}>Clear</button></div><div className="table-wrap"><table><thead><tr><th>Business</th><th>Type</th><th>Date</th><th>Mode</th><th>Reference</th><th>Amount</th></tr></thead><tbody>{result.data.map((row) => <tr key={row.id}><td>{String(row.business_name ?? '—')}</td><td>{Number(row.payment_type) === 1 ? 'Installation' : 'Subscription'}</td><td>{displayDate(row.payment_date)}</td><td>{Number(row.payment_mode) === 1 ? 'Cash' : 'Bank / UPI'}</td><td>{String(row.reference_number ?? '—')}</td><td><strong>{money(row.paid_amount)}</strong></td></tr>)}</tbody></table>{result.data.length === 0 && <Empty title="No collections found" text="Payments in the selected dates will appear here."/>}</div><Pagination page={page} total={result.meta.total} pageSize={result.meta.pageSize} onPage={setPage}/></section></>
}

export function ClientDetail({ id, navigate, backRoute = 'clients' }: { id: string; navigate: (route: string) => void; backRoute?: string }) {
  const [client, setClient] = useState<Row>(), [featureData, setFeatureData] = useState<Awaited<ReturnType<typeof api.getClientFeatures>>>(), [paymentData, setPaymentData] = useState<Record<string, unknown>>(), [error, setError] = useState('')
  useEffect(() => { void Promise.all([api.getClient(id), api.getClientFeatures(id), api.getPayments(id)]).then(([c, f, p]) => { setClient(c); setFeatureData(f); setPaymentData(p) }).catch((reason) => setError((reason as Error).message)) }, [id])
  if (error) return <><button className="back-link" onClick={() => navigate(backRoute)}>← Back to clients</button><div className="alert error">{error}</div></>
  if (!client) return <div className="loading-bar">Loading client workspace…</div>
  const enabled = featureData?.clientFeatures.filter((item) => Number(item.status) === 1).length ?? 0
  return <><button className="back-link" onClick={() => navigate(backRoute)}>← Back to clients</button><PageHeader eyebrow="Client workspace" title={String(client.business_name)} description={`${String(client.contact_person ?? 'Client')} · ${String(client.mobile ?? '')}`} actions={<Status value={client.status}/>}/>
    <section className="client-hero"><div><span>Contract period</span><strong>{displayDate(client.start_date)} → {displayDate(client.end_date)}</strong></div><div><span>Installation value</span><strong>{money(client.final_amount)}</strong></div><div><span>Subscription</span><strong>{subscriptionLabel(client.subscription_duration)} · {money(client.subscription_final_amount)}</strong></div><div><span>Enabled capabilities</span><strong>{enabled}</strong></div></section>
    <section className="detail-grid"><article className="panel detail-card"><span className="eyebrow">Business details</span><h2>Account profile</h2><dl><div><dt>Email</dt><dd>{String(client.email ?? '—')}</dd></div><div><dt>Location</dt><dd>{[client.city, client.address].filter(Boolean).join(', ')}</dd></div><div><dt>GST number</dt><dd>{String(client.gst_number ?? '—')}</dd></div><div><dt>PAN</dt><dd>{String(client.pan_number ?? '—')}</dd></div></dl></article><article className="panel detail-card"><span className="eyebrow">Commercials</span><h2>Payment position</h2><dl><div><dt>Installation received</dt><dd>{money(paymentData?.softwareReceived)}</dd></div><div><dt>Installation balance</dt><dd>{money(paymentData?.softwareBalance)}</dd></div><div><dt>Subscription received</dt><dd>{money(paymentData?.amcReceived)}</dd></div><div><dt>Subscription balance</dt><dd>{money(paymentData?.amcBalance)}</dd></div></dl></article></section>
    <section className="panel access-card"><div className="panel-title"><div><span className="eyebrow">Product access</span><h2>Enabled ZenxPOS capabilities</h2></div><button className="button ghost" onClick={() => navigate('clients')}>Manage in clients</button></div><div className="access-pills">{featureData?.features.flatMap((feature) => { const children = feature.subFeatures ?? []; const active = featureData.clientFeatures.filter((item) => Number(item.status) === 1 && String(item.feature_id) === String(feature.id)); if (!active.length) return []; if (!children.length) return [<span key={feature.id}>{String(feature.feature)}</span>]; return children.filter((sub) => active.some((item) => String(item.sub_feature_id) === String(sub.id))).map((sub) => <span key={sub.id}>{String(feature.feature)} · {String(sub.sub_feature)}</span>) })}{enabled === 0 && <span className="muted">No capabilities assigned</span>}</div></section>
  </>
}

function businessTypeName(row: Row, lookups?: Lookups) { const type = lookups?.businessTypes.find((item) => String(item.id) === String(row.business_type_id)); return String(row.display_name ?? type?.display_name ?? row.business_type ?? type?.business_type ?? 'Business') }
function stateName(row: Row, lookups?: Lookups) { return String(lookups?.states.find((item) => String(item.id) === String(row.state_id))?.state_name ?? '') }
function subscriptionLabel(value: unknown) { return ({ 1: 'Quarterly', 2: 'Half yearly', 3: 'Yearly' } as Record<number, string>)[Number(value)] ?? '—' }
