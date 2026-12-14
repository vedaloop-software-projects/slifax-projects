'use client'

import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUpRight, Building2, Check, CheckCheck, Layers3, Network, Store } from 'lucide-react'
import { pricing } from '@/content/pages'
import { site, telHref } from '@/content/site'
import { formatRupees, plans as livePlans, type Plan, type PlanDisplay } from '@/lib/api'
import { ContactForm } from './contact-form'

// Plans load in the browser through the same-origin /api rewrite (or NEXT_PUBLIC_API_BASE_URL).
// Until they arrive the page shows skeletons; if they cannot be loaded it falls back to the
// quote-only content in pricing.plans, which never shows prices. Super admin can show the
// plans without prices ('contact') or not at all ('hidden': only the quote form remains).
type PlanState = { status: 'loading' } | { status: 'live'; plans: Plan[]; display: PlanDisplay } | { status: 'fallback' } | { status: 'hidden' }

const helpMeChoose = 'Help me choose'
const planIcons = [Store, Layers3, Building2, Network]
const planNumber = (index: number) => String(index + 1).padStart(2, '0')

export function PricingInquiry() {
  const [state, setState] = useState<PlanState>({ status: 'loading' })
  const [selected, setSelected] = useState(helpMeChoose)
  const [subject, setSubject] = useState('Help me choose a ZenxPOS plan')
  const quoteHeading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    let active = true
    livePlans()
      .then(({ display, plans: rows }) => { if (active) setState(display === 'hidden' ? { status: 'hidden' } : rows.length ? { status: 'live', plans: rows, display } : { status: 'fallback' }) })
      .catch(() => { if (active) setState({ status: 'fallback' }) })
    return () => { active = false }
  }, [])

  const live = state.status === 'live' ? state.plans : []
  const showPrices = state.status === 'live' && state.display === 'show'
  const planNames = state.status === 'live' ? live.map(plan => plan.name) : state.status === 'fallback' ? pricing.plans.map(plan => plan.name) : []
  const selectValue = planNames.includes(selected) ? selected : helpMeChoose
  // The accent goes to the highest-priced plan(s), and only when prices actually differ.
  // Without prices, the plan with the most modules is the accented one.
  const prices = live.map(plan => showPrices ? plan.offerPrice ?? 0 : plan.modules.length)
  const featured = (plan: Plan) => Math.max(...prices) > Math.min(...prices) && (showPrices ? plan.offerPrice ?? 0 : plan.modules.length) === Math.max(...prices)
  const gridCount = String(Math.min(state.status === 'live' ? live.length : pricing.plans.length, 4))

  function choose(plan: string, scroll = true) {
    setSelected(plan)
    setSubject(plan === helpMeChoose ? 'Help me choose a ZenxPOS plan' : `Request a quote for ZenxPOS ${plan}`)
    if (scroll && quoteHeading.current) {
      quoteHeading.current.focus({ preventScroll: true })
      document.getElementById('quote')?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })
    }
  }

  return <>
    {state.status !== 'hidden' && <>
    <section className="zx-pricing-plans zx-pricing-shell" id="plans" aria-labelledby="plans-title" aria-busy={state.status === 'loading'}>
      <div className="zx-pricing-section-heading"><div><p className="zx-pricing-eyebrow">CLEAR STARTING POINTS. YOUR PERFECT FIT.</p><h2 id="plans-title">Choose your direction.</h2></div><p>Your quote brings together the software, setup and support your business needs.</p></div>
      {state.status === 'loading' && <>
        <p className="sr-only" role="status">Loading plans and prices…</p>
        <div className="zx-pricing-grid" data-count="2" aria-hidden>{[0, 1].map(index => <PlanSkeleton key={index} />)}</div>
      </>}
      {state.status === 'live' && <div className="zx-pricing-grid" data-count={gridCount}>
        {live.map((plan, index) => <LivePlanCard key={`${plan.id}-${plan.name}`} plan={plan} index={index} featured={featured(plan)} showTagline={live.some(row => row.tagline)} showPrice={showPrices} onChoose={choose} />)}
      </div>}
      {state.status === 'fallback' && <div className="zx-pricing-grid" data-count={gridCount}>
        {pricing.plans.map((plan, index) => <article className={`zx-plan-card${index ? ' zx-plan-card--premium' : ''}`} key={plan.name}>
          <div className="zx-plan-top"><span className="zx-plan-icon">{index ? <Layers3 size={24} aria-hidden /> : <Store size={24} aria-hidden />}</span><span>{planNumber(index)}</span></div>
          <p className="zx-plan-eyebrow">{plan.eyebrow}</p><h3>{plan.name}</h3><p className="zx-plan-description">{plan.text}</p>
          <div className="zx-plan-quote"><strong>Built around your business.</strong><span>Personalised pricing, confirmed in your quote.</span></div>
          <button type="button" className="zx-plan-button" onClick={() => choose(plan.name)} aria-label={`Request Quote for ${plan.name}`}>Request Quote<ArrowUpRight size={18} aria-hidden /></button>
          <p className="zx-plan-audience">{plan.audience}</p><ul>{plan.features.map(feature => <li key={feature}><Check size={16} aria-hidden />{feature}</li>)}</ul>
        </article>)}
      </div>}
      <a className="zx-pricing-compare-link" href="#comparison">See the plans side by side<ArrowDown size={16} aria-hidden /></a>
    </section>

    <section className="zx-pricing-comparison" id="comparison" aria-labelledby="comparison-title" aria-busy={state.status === 'loading'}>
      <div className="zx-pricing-shell">
        <div className="zx-pricing-section-heading"><div><p className="zx-pricing-eyebrow">THE DETAILS, AT A GLANCE</p><h2 id="comparison-title">A clearer comparison.</h2></div><p>Find your starting point. We’ll work through the details with you.</p></div>
        {state.status === 'loading' && <div className="zx-comparison-scroll zx-comparison-skeleton" aria-hidden>{[0, 1, 2, 3, 4, 5].map(row => <div key={row}><span className="zx-skeleton" /><span className="zx-skeleton" /><span className="zx-skeleton" /></div>)}</div>}
        {state.status === 'live' && <LiveComparison plans={live} featured={featured} showPrices={showPrices} onChoose={choose} />}
        {state.status === 'fallback' && <div className="zx-comparison-scroll" role="region" aria-label="Plan comparison" tabIndex={0}>
          <table className="zx-comparison-table" data-count={gridCount}>
            <caption>Final inclusions, limits and integrations are confirmed in your quote.</caption>
            <thead><tr><th scope="col">Feature</th>{pricing.plans.map((plan, index) => <th scope="col" className={index ? 'zx-comparison-featured' : undefined} key={plan.name}><span>{planNumber(index)}</span> {plan.name}</th>)}</tr></thead>
            <tbody>{pricing.comparison.map(row => <tr key={row.feature}><th scope="row">{row.feature}</th>{[row.standard, row.premium].map((value, index) => <td className={index ? 'zx-comparison-featured' : undefined} key={index}>{value === 'Available' && <CheckCheck size={16} aria-hidden />}{value}</td>)}</tr>)}</tbody>
            <tfoot><tr><th scope="row">Your next step</th>{pricing.plans.map((plan, index) => <td className={index ? 'zx-comparison-featured' : undefined} key={plan.name}><button type="button" onClick={() => choose(plan.name)} aria-label={`Request Quote for ${plan.name} from comparison`}>Request Quote<ArrowUpRight size={15} aria-hidden /></button></td>)}</tr></tfoot>
          </table>
        </div>}
      </div>
    </section>
    </>}

    <section className="zx-pricing-quote zx-pricing-shell" id="quote" aria-labelledby="quote-title">
      <div className="zx-pricing-quote-copy">
        <p className="zx-pricing-eyebrow">LET’S MAKE IT YOURS</p><h2 id="quote-title" tabIndex={-1} ref={quoteHeading}>Your business.<br /><em>Your next move.</em></h2>
        <p>Tell us what you have in mind. We’ll explore your requirements and put together a quote for your setup.</p>
        <ol className="zx-quote-steps"><li><span>01</span><div><strong>Start with your needs</strong><p>Your business, locations and everyday workflows.</p></div></li><li><span>02</span><div><strong>Find the right setup</strong><p>Explore software, compatible devices and onboarding.</p></div></li><li><span>03</span><div><strong>Get a personalised quote</strong><p>Review the scope and next steps with our team.</p></div></li></ol>
        <label className="zx-quote-selector" htmlFor="quote-plan">Which plan are you exploring?<select id="quote-plan" value={selectValue} onChange={event => choose(event.target.value, false)}><option>{helpMeChoose}</option>{planNames.map(name => <option key={name}>{name}</option>)}</select></label>
        <div className="zx-quote-call"><span>Prefer a conversation?</span><a href={telHref(site.phones[0]!)}>{site.phones[0]}<ArrowUpRight size={16} aria-hidden /></a></div>
      </div>
      {/* Only live plan names are sent as selectedPlan; a fallback choice is sent as 'Help me choose' and kept in the subject. */}
      <ContactForm mode="quote" selectedSolution={selectValue} subject={subject} onSubjectChange={setSubject} planOptions={state.status === 'live' ? planNames : []} />
    </section>
  </>
}

function LivePlanCard({ plan, index, featured, showTagline, showPrice, onChoose }: { plan: Plan; index: number; featured: boolean; showTagline: boolean; showPrice: boolean; onChoose: (plan: string) => void }) {
  const Icon = planIcons[index % planIcons.length]!
  const discounted = plan.mrp !== null && plan.offerPrice !== null && plan.mrp > plan.offerPrice
  const saving = Math.round(plan.discountPercent)
  return <article className={`zx-plan-card${featured ? ' zx-plan-card--premium' : ''}`}>
    <div className="zx-plan-top"><span className="zx-plan-icon"><Icon size={24} aria-hidden /></span><span>{planNumber(index)}</span></div>
    <p className="zx-plan-eyebrow">{plan.moduleLabels.length ? `INCLUDES ${plan.moduleLabels.join(' & ').toUpperCase()}` : 'EVERYDAY ESSENTIALS'}</p>
    <h3>{plan.name}</h3>
    {showTagline && <p className="zx-plan-description">{plan.tagline}</p>}
    {showPrice && plan.offerPrice !== null ? <div className="zx-plan-price">
      <p className="zx-plan-price-meta">
        {discounted && <span className="zx-plan-mrp"><span className="sr-only">Regular price </span><s>{formatRupees(plan.mrp!)}</s></span>}
        {saving > 0 && <span className="zx-plan-save">Save {saving}%</span>}
      </p>
      <p className="zx-plan-offer"><span className="sr-only">{discounted ? 'Offer price ' : 'Price '}</span><strong>{formatRupees(plan.offerPrice)}</strong><span className="zx-plan-period">/{plan.period}</span></p>
      {plan.priceNote && <p className="zx-plan-note">{plan.priceNote}</p>}
    </div> : <div className="zx-plan-quote"><strong>Contact us for pricing.</strong><span>Prices are shared with your quote.</span></div>}
    <button type="button" className="zx-plan-button" onClick={() => onChoose(plan.name)} aria-label={`Request Quote for ${plan.name}`}>Request Quote<ArrowUpRight size={18} aria-hidden /></button>
    {plan.features.length > 0 && <ul>{plan.features.map(feature => <li key={feature}><Check size={16} aria-hidden />{feature}</li>)}</ul>}
  </article>
}

function LiveComparison({ plans, featured, showPrices, onChoose }: { plans: Plan[]; featured: (plan: Plan) => boolean; showPrices: boolean; onChoose: (plan: string) => void }) {
  // One row per module that any plan includes, labelled as the backend names it.
  const modules = new Map<string, string>()
  for (const plan of plans) plan.modules.forEach((module, index) => { if (!modules.has(module)) modules.set(module, plan.moduleLabels[index] ?? module) })
  const column = (plan: Plan) => featured(plan) ? 'zx-comparison-featured' : undefined
  const count = String(Math.min(plans.length, 4))
  return <div className="zx-comparison-scroll" role="region" aria-label="Plan comparison" tabIndex={0}>
    <table className="zx-comparison-table" data-count={count}>
      <caption>Final inclusions, limits and integrations are confirmed in your quote.</caption>
      <thead><tr><th scope="col">Feature</th>{plans.map((plan, index) => <th scope="col" className={column(plan)} key={`${plan.id}-${plan.name}`}><span>{planNumber(index)}</span> {plan.name}</th>)}</tr></thead>
      <tbody>
        <tr><th scope="row">Monthly price</th>{plans.map(plan => <td className={column(plan)} key={`${plan.id}-${plan.name}`}>
          {showPrices && plan.offerPrice !== null ? <>
            <strong className="zx-comparison-price"><span className="sr-only">{plan.mrp !== null && plan.mrp > plan.offerPrice ? 'Offer price ' : 'Price '}</span>{formatRupees(plan.offerPrice)}</strong>
            {plan.mrp !== null && plan.mrp > plan.offerPrice && <span className="zx-comparison-mrp"><span className="sr-only">Regular price </span><s>{formatRupees(plan.mrp)}</s></span>}
          </> : 'Contact us'}
        </td>)}</tr>
        {[...modules].map(([module, label]) => <tr key={module}><th scope="row">{label}</th>{plans.map(plan => <td className={column(plan)} key={`${plan.id}-${plan.name}`}>
          {plan.modules.includes(module) ? <><CheckCheck size={16} aria-hidden />Included</> : <><span className="zx-comparison-none" aria-hidden>—</span><span className="sr-only">Not included</span></>}
        </td>)}</tr>)}
        {pricing.included.map(feature => <tr key={feature}><th scope="row">{feature}</th>{plans.map(plan => <td className={column(plan)} key={`${plan.id}-${plan.name}`}><CheckCheck size={16} aria-hidden />Available</td>)}</tr>)}
        <tr><th scope="row">{pricing.chargedSeparately}</th>{plans.map(plan => <td className={column(plan)} key={`${plan.id}-${plan.name}`}>Charged separately</td>)}</tr>
      </tbody>
      <tfoot><tr><th scope="row">Your next step</th>{plans.map(plan => <td className={column(plan)} key={`${plan.id}-${plan.name}`}><button type="button" onClick={() => onChoose(plan.name)} aria-label={`Request Quote for ${plan.name} from comparison`}>Request Quote<ArrowUpRight size={15} aria-hidden /></button></td>)}</tr></tfoot>
    </table>
  </div>
}

function PlanSkeleton() {
  return <div className="zx-plan-card zx-plan-skeleton">
    <div className="zx-plan-top"><span className="zx-plan-icon" /><span className="zx-skeleton zx-skeleton--tiny" /></div>
    <span className="zx-skeleton zx-skeleton--eyebrow" /><span className="zx-skeleton zx-skeleton--title" />
    <span className="zx-skeleton" /><span className="zx-skeleton zx-skeleton--short" />
    <span className="zx-skeleton zx-skeleton--price" /><span className="zx-skeleton zx-skeleton--button" />
    {[0, 1, 2, 3].map(line => <span className="zx-skeleton zx-skeleton--line" key={line} />)}
  </div>
}
