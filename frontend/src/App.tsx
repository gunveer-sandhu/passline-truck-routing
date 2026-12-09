import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertCircle, ArrowRight, ArrowUpRight, CalendarDays, ChevronDown, Info, LoaderCircle, Route as RouteIcon, Weight } from 'lucide-react'
import PlacePicker from './PlacePicker'
import { planLiveTrip } from './live-plan'
import type { LiveStage } from './live-plan'
import { DEPARTURE_HORIZON_DAYS, departureInputBounds, departureLimits, formatTime, formatWeight, formatZone, localDeparture, PlannerError, request, SAMPLE_SCENARIOS, toInstant } from './planner'
import { Checkpoints, Corridor, RouteComparison, TripDecision } from './TripReview'
import type { Place, Plan, PlanRequest, Sample, Spacing } from './types'

const spacings = [10, 25, 50] as const
const sampleLoads = [30_000, 30_001, 42_000] as const
const sampleDepartures = [0, 12] as const

type SampleOptions = Sample & { weightLb: number; spacingMi: Spacing }
const initialSample: SampleOptions = { scenario: 'washington', departureOffsetHours: 0, weightLb: 42_000, spacingMi: 25 }

type Selection = { routeId: string | null; checkpointId: string | null }
type Pending = { kind: 'sample' } | { kind: 'live'; input: PlanRequest; stage: LiveStage } | null
type Notice = { kind: 'error' | 'status'; message: string; retry?: PlanRequest }

const LIVE_PROGRESS: Record<LiveStage, string> = {
  starting: 'Starting live planning…',
  routing: 'Finding truck routes…',
  weather: 'Fetching hourly weather…',
  ranking: 'Comparing route risk…',
}
const EDIT_TRIP_ERRORS = new Set(['invalid_place', 'same_place', 'trip_too_long', 'invalid_departure', 'invalid_weight', 'invalid_spacing', 'no_routes'])

function SampleReplay({ options, pending, disabled, onChange }: {
  options: SampleOptions
  pending: boolean
  disabled: boolean
  onChange: (next: SampleOptions) => void
}) {
  return (
    <section className="panel sample-replay" aria-labelledby="sample-title" aria-busy={pending}>
      <div className="sample-copy">
        <h2 id="sample-title">Sample trip settings</h2>
        <p id="sample-scenario-help">Seattle to Spokane with simulated weather. {SAMPLE_SCENARIOS[options.scenario].hint}</p>
      </div>
      <fieldset className="sample-options" disabled={disabled}>
        <legend className="sr-only">Sample options</legend>
        <label className="sample-select">
          <span>Weather scenario</span>
          <select aria-describedby="sample-scenario-help" value={options.scenario}
            onChange={event => onChange({ ...options, scenario: event.target.value as Sample['scenario'] })}>
            {Object.entries(SAMPLE_SCENARIOS).map(([id, scenario]) => <option key={id} value={id}>{scenario.label}</option>)}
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
      </fieldset>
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
  const [pending, setPending] = useState<Pending>({ kind: 'sample' })
  const [notice, setNotice] = useState<Notice | null>(null)
  const [selection, setSelection] = useState<Selection>({ routeId: null, checkpointId: null })
  const [sampleOpen, setSampleOpen] = useState(false)
  const [sampleOptions, setSampleOptions] = useState(initialSample)
  const [forecastTarget, setForecastTarget] = useState<{ eta: string } | null>(null)
  const [dirty, setDirty] = useState(false)
  const editedTime = useRef(false)
  const seededLiveForm = useRef(false)
  const lastSample = useRef(initialSample)
  const inFlight = useRef<AbortController | null>(null)
  const compareButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const retryButton = useRef<HTMLButtonElement>(null)
  const sampleControls = useRef<HTMLDivElement>(null)
  const selectedRoute = plan?.routes.find(route => route.id === selection.routeId)
  const priorPlanLabel = plan && (plan.mode === 'demo' ? 'Showing the previous sample trip.' : 'Showing the previous live trip.')
  const retry = notice?.retry
  const departureBounds = draft.origin ? departureInputBounds(draft.origin.timezone) : undefined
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
    setNotice(null)
    setSampleOptions(options)
    setPending({ kind: 'sample' })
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
        setNotice({ kind: 'error', message: message(caught) })
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null
        setPending(null)
      }
    }
  }, [showPlan])

  useEffect(() => {
    void loadSample()
    return () => inFlight.current?.abort()
  }, [loadSample])

  useEffect(() => {
    if (sampleOpen) sampleControls.current?.scrollIntoView({ block: 'nearest' })
  }, [sampleOpen])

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
    if (plan?.mode !== 'demo' && pending?.kind !== 'sample') void loadSample(lastSample.current)
  }

  function replay(options: SampleOptions) {
    if (pending?.kind === 'live') return
    const keepSelection = plan?.mode === 'demo' && plan.sample?.scenario === options.scenario
      && plan.sample.departureOffsetHours === options.departureOffsetHours && plan.spacingMi === options.spacingMi
    void loadSample(options, keepSelection)
  }

  function edit(changes: Partial<Draft>) {
    setDraft(previous => ({ ...previous, ...changes }))
    setDirty(true)
    setNotice(null)
  }

  function restorePlanningFocus() {
    if (document.activeElement === cancelButton.current) {
      window.requestAnimationFrame(() => (retryButton.current ?? compareButton.current)?.focus({ preventScroll: true }))
    }
  }

  function cancelLive() {
    if (pending?.kind !== 'live') return
    restorePlanningFocus()
    inFlight.current?.abort()
    inFlight.current = null
    setPending(null)
    setNotice({ kind: 'status', message: 'Live planning canceled.', retry: pending.input })
  }

  async function startLive(input: PlanRequest) {
    if (inFlight.current) return
    const controller = new AbortController()
    inFlight.current = controller
    setNotice(null)
    setPending({ kind: 'live', input, stage: 'starting' })
    window.requestAnimationFrame(() => {
      if (inFlight.current === controller) cancelButton.current?.focus({ preventScroll: true })
    })
    try {
      const next = await planLiveTrip(input, controller.signal, stage => {
        if (inFlight.current === controller) {
          setPending({ kind: 'live', input, stage })
        }
      })
      if (inFlight.current !== controller || controller.signal.aborted) return
      setDirty(false)
      setSampleOpen(false)
      showPlan(next)
      if (next.routes.some(route => route.summary.unknownMi > 0)) {
        setNotice({ kind: 'status', message: 'Retry to check for updated forecast coverage.', retry: input })
      }
    } catch (caught) {
      if (inFlight.current === controller && !controller.signal.aborted) {
        const needsEdit = caught instanceof PlannerError && caught.code && EDIT_TRIP_ERRORS.has(caught.code)
        setNotice({ kind: 'error', message: message(caught), retry: needsEdit ? undefined : input })
      }
    } finally {
      if (inFlight.current === controller) {
        restorePlanningFocus()
        inFlight.current = null
        setPending(null)
      }
    }
  }

  function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    if (!draft.origin || !draft.destination) {
      setNotice({ kind: 'error', message: 'Choose an origin and destination from the U.S. place suggestions.' })
      return
    }
    if (draft.origin.lat === draft.destination.lat && draft.origin.lon === draft.destination.lon) {
      setNotice({ kind: 'error', message: 'Choose two different locations.' })
      return
    }

    let departure: string
    try {
      departure = toInstant(draft.departure, draft.origin.timezone)
    } catch {
      setNotice({ kind: 'error', message: 'This departure time is ambiguous or invalid in the origin time zone. Choose another time.' })
      return
    }
    const departureTime = Date.parse(departure)
    const { earliest, latest } = departureLimits()
    if (departureTime < earliest || departureTime > latest) {
      setNotice({ kind: 'error', message: `Choose a departure within the next ${DEPARTURE_HORIZON_DAYS} days.` })
      return
    }
    void startLive({
      origin: draft.origin,
      destination: draft.destination,
      departure,
      weightLb: Number(draft.weight),
      spacingMi: draft.spacing,
    })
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
          {plan && <span className={`data-status ${plan.mode === 'demo' ? 'demo' : hasWeather ? 'live' : 'unavailable'}`}>
            <i aria-hidden="true" /> {plan.mode === 'demo' ? 'Sample data' : hasWeather ? 'Live forecast' : 'Forecast unavailable'}
          </span>}
        </div>
      </header>

      <main className="workspace">
        <div className="page-heading">
          <h1>Route planner</h1>
          <p>Compare weather along truck routes. Search by U.S. city or ZIP code.</p>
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
                <input id="departure" type="datetime-local" aria-describedby="departure-zone departure-window" required
                  min={departureBounds?.min} max={departureBounds?.max} value={draft.departure}
                  onChange={event => {
                    editedTime.current = true
                    edit({ departure: event.target.value })
                  }} />
              </div>
              <span id="departure-window" className="sr-only">Choose a departure within the next {DEPARTURE_HORIZON_DAYS} days.</span>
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
                      onChange={() => edit({ spacing })} />
                    <span>{spacing} mi</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <button className="compare-button" type="submit" ref={compareButton}>
              {pending?.kind === 'live' ? <LoaderCircle className="spin" size={18} aria-hidden="true" /> : <RouteIcon size={18} aria-hidden="true" />}
              {pending?.kind === 'live' ? 'Comparing…' : 'Compare live routes'}
            </button>
          </fieldset>
        </form>

        {pending?.kind === 'live' && (
          <div className="notice notice-info live-notice">
            <div className="live-notice-message">
              <LoaderCircle className="spin" size={17} aria-hidden="true" />
              <div>
                <p role="status">{LIVE_PROGRESS[pending.stage]}</p>
                {priorPlanLabel && <p className="notice-context">{priorPlanLabel}</p>}
              </div>
            </div>
            <button className="live-action" type="button" ref={cancelButton} onClick={cancelLive}>Cancel planning</button>
          </div>
        )}
        {notice && (
          <div className={`notice notice-${notice.kind === 'error' ? 'error' : 'info'} live-notice`}>
            <div className="live-notice-message" role={notice.kind === 'error' ? 'alert' : 'status'}>
              {notice.kind === 'error' ? <AlertCircle size={17} aria-hidden="true" /> : <Info size={17} aria-hidden="true" />}
              <span>{notice.message}</span>
            </div>
            {retry && <button className="live-action" type="button" ref={retryButton} onClick={() => void startLive(retry)}>Retry same trip</button>}
          </div>
        )}
        {plan?.warnings.map(warning => <div className="notice notice-info" key={warning}><Info size={17} aria-hidden="true" /><span>{warning}</span></div>)}
        <div className="results-actions" ref={sampleControls}>
          <div className="results-context">
            <div aria-live="polite">
              {pending?.kind === 'sample' ? <p className="results-loading"><LoaderCircle size={15} className="spin" aria-hidden="true" /> Loading sample trip…</p> :
                plan && <p className="results-meta">
                  <strong>{plan.mode === 'demo' ? 'Sample trip' : 'Live trip'}</strong>{' '}
                  {dirty && plan.mode === 'live' && <><span>Live inputs changed</span>{' '}</>}
                  <span>Departure {formatTime(plan.departure, plan.origin.timezone)}</span>{' '}
                  <span>{formatWeight(plan.weightLb)}</span>{' '}
                  <span>{plan.spacingMi} mi checkpoints</span>
                </p>}
            </div>
            <button className="sample-button" type="button" onClick={toggleSample} disabled={pending?.kind === 'live'}
              aria-expanded={sampleOpen} aria-controls="sample-replay">
              {sampleOpen || plan?.mode === 'demo' || pending?.kind === 'sample' ? 'Sample trip options' : 'Show sample trip'}
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </div>
          <div id="sample-replay" hidden={!sampleOpen}>
            <SampleReplay options={sampleOptions} pending={pending?.kind === 'sample'} disabled={pending?.kind === 'live'} onChange={replay} />
          </div>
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
