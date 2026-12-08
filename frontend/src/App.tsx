import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertCircle, ArrowRight, ArrowUpRight, CalendarDays, ChevronDown, FlaskConical, Info, LoaderCircle, Route as RouteIcon, Weight } from 'lucide-react'
import PlacePicker from './PlacePicker'
import { formatTime, formatWeight, formatZone, localDeparture, request, toInstant } from './planner'
import { Checkpoints, Corridor, RouteComparison, TripDecision } from './TripReview'
import type { Place, Plan, PlanRequest, Sample, Spacing } from './types'

const spacings = [10, 25, 50] as const
const sampleLoads = [30_000, 30_001, 42_000] as const
const sampleDepartures = [0, 12] as const

type SampleOptions = Sample & { weightLb: number; spacingMi: Spacing }
const initialSample: SampleOptions = { scenario: 'washington', departureOffsetHours: 0, weightLb: 42_000, spacingMi: 25 }

type Selection = { routeId: string | null; checkpointId: string | null }

function SampleReplay({ options, pending, onChange }: {
  options: SampleOptions
  pending: boolean
  onChange: (next: SampleOptions) => void
}) {
  return (
    <section className="panel sample-replay" aria-labelledby="sample-title" aria-busy={pending}>
      <div className="sample-copy">
        <h2 id="sample-title">Sample replay</h2>
        <p>Seattle to Spokane · Simulated weather on a fixed timeline</p>
      </div>
      <div className="sample-options">
        <label className="sample-select">
          <span>Sample scenario</span>
          <select value={options.scenario} onChange={event => onChange({ ...options, scenario: event.target.value as Sample['scenario'] })}>
            <option value="washington">Moving storm</option>
            <option value="no-safe-route">No route eligible</option>
          </select>
        </label>
        <fieldset className="sample-choice">
          <legend>Sample departure</legend>
          <div className="choice-items">
            {sampleDepartures.map(offset => (
              <label key={offset}>
                <input type="radio" name="sample-departure" checked={options.departureOffsetHours === offset}
                  onChange={() => onChange({ ...options, departureOffsetHours: offset })} />
                <span>{offset === 0 ? '8:00 AM' : '8:00 PM'}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="sample-choice">
          <legend>Sample load</legend>
          <div className="choice-items">
            {sampleLoads.map(weight => (
              <label key={weight}>
                <input type="radio" name="sample-load" checked={options.weightLb === weight}
                  onChange={() => onChange({ ...options, weightLb: weight })} />
                <span>{formatWeight(weight)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="sample-select sample-spacing">
          <span>Sample spacing</span>
          <select value={options.spacingMi} onChange={event => onChange({ ...options, spacingMi: Number(event.target.value) as Spacing })}>
            {spacings.map(spacing => <option key={spacing} value={spacing}>{spacing} mi</option>)}
          </select>
        </label>
      </div>
    </section>
  )
}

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
  const [selection, setSelection] = useState<Selection>({ routeId: null, checkpointId: null })
  const [sampleOpen, setSampleOpen] = useState(false)
  const [sampleOptions, setSampleOptions] = useState(initialSample)
  const [forecastTarget, setForecastTarget] = useState<{ eta: string } | null>(null)
  const [dirty, setDirty] = useState(false)
  const editedTime = useRef(false)
  const seededLiveForm = useRef(false)
  const lastSample = useRef(initialSample)
  const inFlight = useRef<AbortController | null>(null)
  const selectedRoute = plan?.routes.find(route => route.id === selection.routeId)
  const hasWeather = plan?.mode === 'live' && (
    plan.routes.some(route => route.checkpoints.some(point => point.weather && Object.values(point.weather).some(value => value !== null)))
    || plan.forecast.frames.some(frame => frame.values.some(reading => reading?.some(value => value !== null)))
  )

  const showPlan = useCallback((next: Plan, keepSelection = false) => {
    setPlan(next)
    setForecastTarget(null)
    setSelection(current => {
      const retained = keepSelection && next.routes.find(route => route.id === current.routeId)
      if (retained) {
        return {
          routeId: retained.id,
          checkpointId: retained.checkpoints.some(point => point.id === current.checkpointId) ? current.checkpointId : null,
        }
      }
      return { routeId: next.recommendedRouteId ?? next.routes[0]?.id ?? null, checkpointId: null }
    })
  }, [])

  const loadSample = useCallback(async (options: SampleOptions = initialSample, keepSelection = false) => {
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    setError(null)
    setSampleOptions(options)
    setPending('sample')
    try {
      const query = new URLSearchParams({
        scenario: options.scenario,
        departureOffsetHours: String(options.departureOffsetHours),
        spacingMi: String(options.spacingMi),
        weightLb: String(options.weightLb),
      })
      const next = await request<Plan>(`/api/demo?${query}`, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!seededLiveForm.current) {
        seededLiveForm.current = true
        setDraft(previous => {
          if (previous.originText || previous.destinationText || editedTime.current) return previous
          return {
            ...previous,
            origin: next.origin,
            destination: next.destination,
            originText: next.origin.label,
            destinationText: next.destination.label,
            departure: localDeparture(next.origin.timezone),
          }
        })
      }
      lastSample.current = options
      showPlan(next, keepSelection)
    } catch (caught) {
      if (!controller.signal.aborted) {
        setSampleOptions(lastSample.current)
        setError(message(caught))
      }
    } finally {
      if (!controller.signal.aborted) setPending(null)
    }
  }, [showPlan])

  useEffect(() => {
    void loadSample()
    return () => inFlight.current?.abort()
  }, [loadSample])

  const selectRoute = useCallback((id: string) => {
    setSelection(current => current.routeId === id ? current : { routeId: id, checkpointId: null })
  }, [])

  const selectCheckpoint = useCallback((routeId: string, id: string) => {
    setSelection({ routeId, checkpointId: id })
  }, [])

  const clearCheckpoint = useCallback(() => {
    setSelection(current => ({ ...current, checkpointId: null }))
  }, [])

  const showForecastAt = useCallback((eta: string) => {
    setForecastTarget({ eta })
  }, [])

  function inspectCheckpoint(routeId: string, id: string) {
    selectCheckpoint(routeId, id)
    window.requestAnimationFrame(() => {
      const inspector = document.getElementById('checkpoint-inspector')
      inspector?.focus({ preventScroll: true })
      inspector?.scrollIntoView({ block: 'nearest' })
    })
  }

  function toggleSample() {
    if (sampleOpen) {
      setSampleOpen(false)
      return
    }
    setSampleOpen(true)
    if (plan?.mode !== 'demo' && pending !== 'sample') void loadSample(lastSample.current)
  }

  function replay(options: SampleOptions) {
    const keepSelection = plan?.mode === 'demo' && plan.sample?.scenario === options.scenario
      && plan.sample.departureOffsetHours === options.departureOffsetHours && plan.spacingMi === options.spacingMi
    void loadSample(options, keepSelection)
  }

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
      if (!controller.signal.aborted) {
        setDirty(false)
        setSampleOpen(false)
        showPlan(next)
      }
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
            <button className="sample-button" type="button" onClick={toggleSample} disabled={pending === 'live'}
              aria-expanded={sampleOpen} aria-controls="sample-replay">
              <FlaskConical size={16} aria-hidden="true" /> Explore sample <ChevronDown size={13} aria-hidden="true" />
            </button>
            {plan && <span className={`data-status ${plan.mode === 'demo' ? 'demo' : hasWeather ? 'live' : 'unavailable'}`}>
              <i aria-hidden="true" /> {plan.mode === 'demo' ? 'Sample data' : hasWeather ? 'Live forecast' : 'Forecast unavailable'}
            </span>}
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
              {pending === 'live' ? 'Comparing…' : 'Compare live routes'}
            </button>
          </fieldset>
        </form>

        {error && <div className="notice notice-error" role="alert"><AlertCircle size={17} aria-hidden="true" /><span>{error}</span></div>}
        {plan?.warnings.map(warning => <div className="notice notice-info" key={warning}><Info size={17} aria-hidden="true" /><span>{warning}</span></div>)}
        <div className="results-context" aria-live="polite">
          {pending === 'sample' ? <span><LoaderCircle size={15} className="spin" /> Loading sample trip…</span> :
            pending === 'live' ? <span><LoaderCircle size={15} className="spin" /> Checking truck routes and hourly weather…</span> :
              plan && <span>
                {plan.mode === 'demo' ? 'Sample trip' : 'Live trip'}
                {dirty && plan.mode === 'live' && ' · Live inputs changed'}
                {' · Departure '}{formatTime(plan.departure, plan.origin.timezone)}
                {' · '}{formatWeight(plan.weightLb)}{' · '}{plan.spacingMi} mi checkpoints
              </span>}
        </div>
        <div id="sample-replay" hidden={!sampleOpen}>
          <SampleReplay options={sampleOptions} pending={pending === 'sample'} onChange={replay} />
        </div>
        <TripDecision plan={plan} onInspect={inspectCheckpoint} />
        <div className="review-grid">
          <Corridor plan={plan} selectedRouteId={selection.routeId} selectedCheckpointId={selection.checkpointId}
            forecastTarget={forecastTarget} onSelectRoute={selectRoute} onSelectCheckpoint={selectCheckpoint} onClearCheckpoint={clearCheckpoint} />
          <aside className="review-rail" aria-label="Trip analysis">
            <RouteComparison plan={plan} selectedRoute={selectedRoute} onSelectRoute={selectRoute} />
            <Checkpoints plan={plan} route={selectedRoute} selectedCheckpointId={selection.checkpointId}
              onSelectCheckpoint={selectCheckpoint} onClearCheckpoint={clearCheckpoint} onShowForecast={showForecastAt} />
          </aside>
        </div>

        <footer className="workspace-footer">
          <details>
            <summary>How routes rank</summary>
            <p>Routes with forecast No Travel stretches or unknown checkpoint risk are ineligible. Eligible routes are ranked by severe miles, high miles, distance-weighted average risk, then drive time.</p>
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
