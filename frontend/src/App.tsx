import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertCircle, ArrowRight, ArrowUpRight, CalendarDays, FlaskConical, Info, LoaderCircle, Route as RouteIcon, Weight } from 'lucide-react'
import PlacePicker from './PlacePicker'
import { departureField, formatWeight, formatZone, localDeparture, request, toInstant } from './planner'
import { Checkpoints, Corridor, RouteComparison } from './TripReview'
import type { Place, Plan, PlanRequest, Spacing } from './types'

const spacings = [10, 25, 50] as const

type Draft = {
  origin: Place | null
  destination: Place | null
  originText: string
  destinationText: string
  departure: string
  weight: string
  spacing: Spacing
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Unexpected service error. Please try again.'
}

export default function App() {
  const [draft, setDraft] = useState<Draft>(() => ({
    origin: null,
    destination: null,
    originText: '',
    destinationText: '',
    departure: localDeparture(undefined),
    weight: '42000',
    spacing: 25,
  }))
  const [plan, setPlan] = useState<Plan | null>(null)
  const [pending, setPending] = useState<'sample' | 'live' | null>('sample')
  const [error, setError] = useState<string | null>(null)
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null)
  const [selectedCheckpointId, setSelectedCheckpointId] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const editedTime = useRef(false)
  const inFlight = useRef<AbortController | null>(null)
  const selectedRoute = plan?.routes.find(route => route.id === selectedRouteId)

  const showPlan = useCallback((next: Plan) => {
    setPlan(next)
    setSelectedRouteId(next.recommendedRouteId ?? next.routes[0]?.id ?? null)
    setSelectedCheckpointId(null)
    setDirty(false)
  }, [])

  const loadSample = useCallback(async () => {
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    setError(null)
    setPending('sample')
    try {
      const next = await request<Plan>('/api/demo', { signal: controller.signal })
      if (controller.signal.aborted) return
      editedTime.current = false
      setDraft({
        origin: next.origin,
        destination: next.destination,
        originText: next.origin.label,
        destinationText: next.destination.label,
        departure: departureField(next.departure, next.origin.timezone),
        weight: String(next.weightLb),
        spacing: next.spacingMi,
      })
      showPlan(next)
    } catch (caught) {
      if (!controller.signal.aborted) setError(message(caught))
    } finally {
      if (!controller.signal.aborted) setPending(null)
    }
  }, [showPlan])

  useEffect(() => {
    void loadSample()
    return () => inFlight.current?.abort()
  }, [loadSample])

  const selectRoute = useCallback((id: string) => {
    setSelectedRouteId(id)
    setSelectedCheckpointId(null)
  }, [])

  const selectCheckpoint = useCallback((routeId: string, id: string) => {
    setSelectedRouteId(routeId)
    setSelectedCheckpointId(current => current === id ? null : id)
  }, [])

  function edit(changes: Partial<Draft>) {
    setDraft(previous => ({ ...previous, ...changes }))
    setDirty(true)
  }

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    if (!draft.origin || !draft.destination) {
      setError('Choose an origin and destination from the place suggestions.')
      return
    }

    let departure: string
    try {
      departure = toInstant(draft.departure, draft.origin.timezone)
    } catch {
      setError('This departure time is ambiguous or invalid in the origin time zone. Choose another time.')
      return
    }
    const input: PlanRequest = {
      origin: draft.origin,
      destination: draft.destination,
      departure,
      weightLb: Number(draft.weight),
      spacingMi: draft.spacing,
    }
    const controller = new AbortController()
    inFlight.current = controller
    setError(null)
    setPending('live')
    try {
      const next = await request<Plan>('/api/plan', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      if (!controller.signal.aborted) showPlan(next)
    } catch (caught) {
      if (!controller.signal.aborted) setError(message(caught))
    } finally {
      if (!controller.signal.aborted) setPending(null)
    }
  }

  return (
    <>
      <a className="skip-link" href="#trip-form">Skip to trip planner</a>
      <header className="top-bar">
        <div className="top-inner">
          <div className="brand">
            <span className="brand-mark"><ArrowRight size={23} strokeWidth={2.7} aria-hidden="true" /></span>
            <span className="brand-name">Passline</span>
            <span className="brand-description">Weather routing</span>
          </div>
          <div className="header-actions">
            <button className="sample-button" type="button" onClick={loadSample} disabled={pending === 'sample'}>
              <FlaskConical size={16} aria-hidden="true" /> Sample trip
            </button>
            {plan && <span className={`data-status ${plan.mode}`}><i aria-hidden="true" /> {plan.mode === 'demo' ? 'Sample data' : 'Live forecast'}</span>}
          </div>
        </div>
      </header>

      <main className="workspace">
        <div className="page-heading">
          <h1>Route planner</h1>
          <p>Compare weather exposure before you hit the road.</p>
        </div>

        <form id="trip-form" className="trip-form panel" onSubmit={compare}>
          <fieldset className="trip-fields" disabled={pending !== null}>
            <legend className="sr-only">Trip details</legend>
            <PlacePicker label="Origin" value={draft.originText} place={draft.origin}
              onChange={(originText, origin) => edit({
                origin, originText,
                ...(origin && !editedTime.current ? { departure: localDeparture(origin.timezone) } : {}),
              })} />
            <PlacePicker label="Destination" value={draft.destinationText} place={draft.destination}
              onChange={(destinationText, destination) => edit({ destination, destinationText })} />
            <div className="trip-field departure-field">
              <label htmlFor="departure">Departure <span id="departure-zone" title={draft.origin?.timezone} aria-hidden="true">{formatZone(draft.origin?.timezone)}</span></label>
              <div className="input-wrap">
                <CalendarDays size={16} aria-hidden="true" />
                <input id="departure" type="datetime-local" aria-describedby="departure-zone" required value={draft.departure} onChange={event => {
                  editedTime.current = true
                  edit({ departure: event.target.value })
                }} />
              </div>
            </div>
            <div className="trip-field weight-field">
              <label htmlFor="load">Load <span>(lb)</span></label>
              <div className="input-wrap">
                <Weight size={16} aria-hidden="true" />
                <input id="load" type="number" inputMode="numeric" min={0} max={60000} step={1} required value={draft.weight}
                  onChange={event => edit({ weight: event.target.value })} />
              </div>
            </div>
            <fieldset className="spacing-group">
              <legend>Checkpoint spacing</legend>
              <div className="spacing-items">
                {spacings.map(spacing => (
                  <label key={spacing}>
                    <input type="radio" name="spacing" value={spacing} checked={draft.spacing === spacing}
                      onChange={() => edit({ spacing })} /> {spacing} <span>mi</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <button className="compare-button" type="submit">
              {pending === 'live' ? <LoaderCircle className="spin" size={18} aria-hidden="true" /> : <RouteIcon size={18} aria-hidden="true" />}
              {pending === 'live' ? 'Comparing…' : 'Compare routes'}
            </button>
          </fieldset>
        </form>

        {error && <div className="notice notice-error" role="alert"><AlertCircle size={17} aria-hidden="true" /><span>{error}</span></div>}
        {plan?.warnings.map(warning => <div className="notice notice-info" key={warning}><Info size={17} aria-hidden="true" /><span>{warning}</span></div>)}
        <div className="results-context" aria-live="polite">
          {pending === 'sample' ? <span><LoaderCircle size={15} className="spin" /> Loading sample trip…</span> :
            pending === 'live' ? <span><LoaderCircle size={15} className="spin" /> Checking truck routes and hourly weather…</span> :
              plan && <span>
                {plan.mode === 'demo' ? 'Sample trip' : 'Trip results'}
                {dirty && ' · Inputs changed'}
                {' · '}{formatWeight(plan.weightLb)}{' · '}{plan.spacingMi} mi checkpoints
              </span>}
        </div>
        <div className="review-grid">
          <Corridor plan={plan} selectedRouteId={selectedRouteId} selectedCheckpointId={selectedCheckpointId}
            onSelectRoute={selectRoute} onSelectCheckpoint={selectCheckpoint} />
          <aside className="review-rail" aria-label="Trip analysis">
            <RouteComparison plan={plan} selectedRoute={selectedRoute} onSelectRoute={selectRoute} />
            <Checkpoints plan={plan} route={selectedRoute} selectedCheckpointId={selectedCheckpointId} onSelectCheckpoint={selectCheckpoint} />
          </aside>
        </div>

        <footer className="workspace-footer">
          <details>
            <summary>How routes rank</summary>
            <p>Routes with No travel conditions or missing checkpoint weather are ineligible. Eligible routes are ranked by severe miles, high miles, distance-weighted average risk, then drive time.</p>
            <p>The forecast supports trip planning. Check official road conditions and restrictions before departure.</p>
          </details>
          <div className="source-links">
            <a href="https://valhalla.github.io/valhalla/" target="_blank" rel="noreferrer">Valhalla <ArrowUpRight size={12} /></a>
            <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo <ArrowUpRight size={12} /></a>
          </div>
        </footer>
      </main>
    </>
  )
}
