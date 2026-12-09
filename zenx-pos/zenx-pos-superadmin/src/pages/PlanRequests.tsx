import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, type PlanRequest } from '../api'
import { Empty, FieldLabel, Modal, PageHeader } from '../ui'
import { Pagination } from './Resources'

const rupees = (value: number) => `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(value)}`
const STATUS_LABELS: Record<PlanRequest['status'], string> = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Replaced or cancelled' }
const toApiDate = (iso: string) => { const [y, m, d] = iso.split('-'); return `${d}-${m}-${y}` }

// Stores ask from the app to start or change their plan. Approving moves the store to the
// plan from today (its own time zone) for 12 months; days left on the old plan are not carried forward.
export function PlanRequestsPage() {
  const [status, setStatus] = useState('pending'), [page, setPage] = useState(1), [result, setResult] = useState<Awaited<ReturnType<typeof api.planRequests>>>()
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [approving, setApproving] = useState<PlanRequest | null>(null)
  const load = useCallback(async () => { try { setResult(await api.planRequests(status, page)); setError('') } catch (reason) { setError((reason as Error).message) } }, [status, page])
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer) }, [load])
  async function reject(row: PlanRequest) {
    const note = prompt(`Reject ${row.businessName}'s request for ${row.planName}? The store stays on ${row.currentPlanName ?? 'no plan'}. Optionally add a reason the store will see:`, '')
    if (note === null) return
    setNotice('')
    try { setNotice((await api.rejectPlanRequest(row.id, note)).message); await load() } catch (reason) { setError((reason as Error).message) }
  }
  return <>
    <PageHeader eyebrow="Client operations" title="Plan Requests" description="Stores asking to start or change their plan from the app. Approve once payment is settled: the new plan starts that day and runs 12 months." actions={<button className="button ghost" onClick={() => void load()}>Refresh</button>}/>
    {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
    <section className="panel table-panel"><div className="filters"><select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }}><option value="pending">Pending{result ? ` (${result.pending})` : ''}</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="cancelled">Replaced or cancelled</option><option value="">All</option></select></div>
      <div className="table-wrap"><table><thead><tr><th>Store</th><th>Change</th><th>Price for 12 months</th><th>Requested</th><th>Status</th><th className="actions-col">Actions</th></tr></thead><tbody>
        {(result?.rows ?? []).map((row) => <tr key={row.id}>
          <td><strong>{row.businessName}</strong><small>{[row.requestedByName, row.mobile].filter(Boolean).join(' · ') || '—'}</small></td>
          <td>{row.currentPlanName ?? 'No plan'} → <b>{row.planName}</b>{row.note && <small>“{row.note}”</small>}</td>
          <td>{row.suggestedAmount === null ? '—' : rupees(row.suggestedAmount)}{row.offerPrice !== null && <small>{rupees(row.offerPrice)} × 12 months + GST</small>}</td>
          <td>{row.requestedOn ?? '—'}</td>
          <td><span className={`status ${row.status === 'approved' ? 'active' : 'inactive'}`}><i/>{STATUS_LABELS[row.status]}</span>{row.status === 'approved' && row.startsOn && <small>{row.startsOn} to {row.endsOn}</small>}{row.reviewNote && <small>{row.reviewNote}</small>}</td>
          <td className="row-actions">{row.status === 'pending' ? <><button onClick={() => { setNotice(''); setApproving(row) }}>Approve</button><button className="danger-link" onClick={() => void reject(row)}>Reject</button></> : '—'}</td>
        </tr>)}
      </tbody></table>{result && result.rows.length === 0 && <Empty title={status === 'pending' ? 'No pending requests' : 'No requests'} text="When a store asks to start or change its plan from the app, it appears here."/>}{!result && !error && <div className="loading-bar">Loading plan requests…</div>}</div>
      {result && <Pagination page={page} total={result.total} pageSize={result.perPage} onPage={setPage}/>}</section>
    {approving && <ApproveModal request={approving} onClose={() => setApproving(null)} onApproved={(message) => { setApproving(null); setNotice(message); void load() }}/>}
  </>
}

function ApproveModal({ request, onClose, onApproved }: { request: PlanRequest; onClose: () => void; onApproved: (message: string) => void }) {
  const [values, setValues] = useState({ amount: request.suggestedAmount === null ? '' : String(request.suggestedAmount), paidAmount: '', paymentMode: '2', referenceNumber: '', paymentDate: '', reviewNote: '' })
  const [error, setError] = useState(''), [saving, setSaving] = useState(false)
  const paid = Number(values.paidAmount) > 0
  async function submit(event: FormEvent) {
    event.preventDefault(); setError('')
    if (paid && values.paymentMode !== '1' && !values.referenceNumber.trim()) { setError('Enter the payment reference number for a bank or UPI payment.'); return }
    setSaving(true)
    try {
      const response = await api.approvePlanRequest(request.id, { amount: values.amount, reviewNote: values.reviewNote, ...(paid ? { paidAmount: values.paidAmount, paymentMode: Number(values.paymentMode), referenceNumber: values.referenceNumber, ...(values.paymentDate ? { paymentDate: toApiDate(values.paymentDate) } : {}) } : {}) })
      onApproved(`${response.message} ${request.businessName} is on ${request.planName} from ${response.data.startsOn} to ${response.data.endsOn}.`)
    } catch (reason) { setError((reason as Error).message) } finally { setSaving(false) }
  }
  return <Modal title={`Approve ${request.planName} · ${request.businessName}`} onClose={onClose}>
    <form onSubmit={submit}>
      {error && <div className="alert error">{error}</div>}
      <div className="form-section"><h3>{request.currentPlanName ?? 'No plan'} → {request.planName}</h3><p className="section-help">{request.planName} starts today in the store's time zone and ends 12 months later. Days left on {request.currentPlanName ?? 'the current contract'} are not carried forward. The store's subscription becomes yearly at the amount below; its subscription GST stays as it is.</p>
        <div className="form-grid">
          <label><FieldLabel required>Subscription amount for 12 months (₹, before GST)</FieldLabel><input type="number" min={0} step={0.01} required value={values.amount} onChange={(e) => setValues({ ...values, amount: e.target.value })}/>{request.offerPrice !== null && <small>Offer price {rupees(request.offerPrice)} × 12</small>}</label>
          <label><FieldLabel>Amount received (₹)</FieldLabel><input type="number" min={0} step={0.01} value={values.paidAmount} placeholder="Leave blank if not paid yet" onChange={(e) => setValues({ ...values, paidAmount: e.target.value })}/></label>
          {paid && <><label><FieldLabel required>Payment mode</FieldLabel><select value={values.paymentMode} onChange={(e) => setValues({ ...values, paymentMode: e.target.value })}><option value="1">Cash</option><option value="2">Bank / UPI</option></select></label>
            <label><FieldLabel required={values.paymentMode !== '1'}>Reference number</FieldLabel><input value={values.referenceNumber} maxLength={255} onChange={(e) => setValues({ ...values, referenceNumber: e.target.value })}/></label>
            <label><FieldLabel>Payment date</FieldLabel><input type="date" value={values.paymentDate} onChange={(e) => setValues({ ...values, paymentDate: e.target.value })}/><small>Blank: the approval day in the store's time zone</small></label></>}
          <label className="span-2"><FieldLabel>Note to the store</FieldLabel><input value={values.reviewNote} maxLength={500} placeholder="Optional" onChange={(e) => setValues({ ...values, reviewNote: e.target.value })}/></label>
        </div></div>
      <div className="form-actions"><button type="button" className="button ghost" onClick={onClose}>Cancel</button><button className="button primary" disabled={saving}>{saving ? 'Approving…' : `Approve ${request.planName}`}</button></div>
    </form>
  </Modal>
}
