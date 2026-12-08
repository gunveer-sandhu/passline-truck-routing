import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { AlertTriangle, ArrowRight, Check, ChevronRight, Clock, CloudRainWind, Info, Layers3, Map, MapPin, Pause, Play, X } from 'lucide-react'
import { FORECAST_LAYERS, FORECAST_PALETTE } from './forecast'
import { exposureMiles, formatDuration, formatMileMarker, formatMiles, formatReading, formatTime, formatWeight, nearestForecastFrame, recommendationReason, RISK_LABELS, RISK_LEVELS, routeLetter } from './planner'
import type { ForecastLayer, Plan, Risk, Route } from './types'

const RouteMap = lazy(() => import('./RouteMap'))

function RiskDot({ risk }: { risk: Risk }) {
  return <span className={`risk-dot risk-${risk}`} aria-hidden="true" />
}

function comparisonRisk(route: Route, other: Route): Risk | null {
  if (other.summary.noTravelMi > 0) return 'no_travel'
  if (other.summary.unknownMi > 0) return 'unknown'
  const severe = Math.round(other.summary.severeMi * 1e8) - Math.round(route.summary.severeMi * 1e8)
  if (severe > 0) return 'severe'
  if (severe === 0 && Math.round(other.summary.highMi * 1e8) > Math.round(route.summary.highMi * 1e8)) return 'high'
  return null
}

function rankedComparator(plan: Plan, route: Route) {
  return plan.routes.find(other => {
    if (other.id === route.id) return false
    const risk = comparisonRisk(route, other)
    switch (plan.recommendationCriterion) {
      case 'only': return risk === 'no_travel' || risk === 'unknown'
      case 'severeMi': return risk === 'severe'
      case 'highMi': return risk === 'high'
      default: return false
    }
  })
}

export function TripDecision({ plan, onInspect }: { plan: Plan | null; onInspect: (routeId: string, checkpointId: string) => void }) {
  if (!plan?.routes.length) return null
  const fastest = plan.routes.reduce((best, route) => route.durationMinutes < best.durationMinutes ? route : best)
  const recommended = plan.routes.find(route => route.id === plan.recommendedRouteId)
  const comparator = recommended?.id === fastest.id ? rankedComparator(plan, recommended) : fastest
  const risk = recommended && comparator ? comparisonRisk(recommended, comparator) :
    !recommended && comparator?.summary.noTravelMi ? 'no_travel' : !recommended ? 'unknown' : null
  const point = comparator?.checkpoints.find(item => item.risk === risk)
  let reason = 'Every option has forecast No Travel conditions, unknown checkpoint risk, or both.'
  if (recommended) {
    const delay = Math.round(recommended.durationMinutes - fastest.durationMinutes)
    const detail = recommendationReason(plan, recommended)
    reason = delay > 0 ? `${detail} Adds ${delay} min vs. ${fastest.name}.` : detail
    if (comparator && risk) {
      const against = delay > 0 ? `Adds ${delay} min vs. ${comparator.name}` : `Compared with ${comparator.name}, this route`
      const connect = delay > 0 ? ' and' : ''
      if (risk === 'no_travel') reason = `${against}${connect} avoids ${formatMiles(comparator.summary.noTravelMi)} of forecast No Travel.`
      if (risk === 'unknown') reason = `${against}${connect} has complete weather across the route.`
      if (risk === 'severe') reason = `${against}${connect} has ${formatMiles(comparator.summary.severeMi - recommended.summary.severeMi)} less Severe exposure.`
      if (risk === 'high') reason = `${against}${connect} has ${formatMiles(comparator.summary.highMi - recommended.summary.highMi)} less High exposure with equal Severe miles.`
    }
  }
  return (
    <section className={`panel decision-strip${recommended ? '' : ' decision-blocked'}`} aria-labelledby="decision-title">
      <div className="decision-icon">
        {recommended ? <Check size={21} strokeWidth={2.6} aria-hidden="true" /> : <AlertTriangle size={21} aria-hidden="true" />}
      </div>
      <div className="decision-copy" aria-live="polite">
        <h2 id="decision-title">{recommended ? `${recommended.name} recommended` : 'No route recommended'}</h2>
        <p>{reason}</p>
      </div>
      {comparator && point && (
        <button className="inspect-button" type="button" onClick={() => onInspect(comparator.id, point.id)}>
          <MapPin size={16} aria-hidden="true" /> Inspect affected stretch <ArrowRight size={15} aria-hidden="true" />
        </button>
      )}
    </section>
  )
}

type CorridorProps = {
  plan: Plan | null
  selectedRouteId: string | null
  selectedCheckpointId: string | null
  forecastTarget: { eta: string } | null
  onSelectRoute: (id: string) => void
  onSelectCheckpoint: (routeId: string, id: string) => void
  onClearCheckpoint: () => void
}

export function Corridor({
  plan, selectedRouteId, selectedCheckpointId, forecastTarget, onSelectRoute, onSelectCheckpoint, onClearCheckpoint,
}: CorridorProps) {
  const [frameIndex, setFrameIndex] = useState(0)
  const [forecastLayer, setForecastLayer] = useState<ForecastLayer>('wind')
  const [showHeatmap, setShowHeatmap] = useState(true)
  const [playing, setPlaying] = useState(false)
  const [etaHint, setEtaHint] = useState<string | null>(null)
  const [forecastPlan, setForecastPlan] = useState(plan)
  const [previousTarget, setPreviousTarget] = useState(forecastTarget)
  if (forecastPlan !== plan) {
    setForecastPlan(plan)
    setPlaying(false)
    const sameSampleHour = plan?.mode === 'demo' && forecastPlan?.mode === 'demo'
      && plan.sample?.scenario === forecastPlan.sample?.scenario
      && plan.departure === forecastPlan.departure && plan.forecast.start === forecastPlan.forecast.start
    if (!sameSampleHour) {
      setFrameIndex(plan ? Math.max(0, nearestForecastFrame(plan, plan.departure)) : 0)
      setEtaHint(null)
    }
  }
  const targetFrame = forecastTarget ? nearestForecastFrame(plan, forecastTarget.eta) : -1
  if (forecastTarget !== previousTarget) {
    setPreviousTarget(forecastTarget)
    if (forecastTarget && targetFrame >= 0) {
      setFrameIndex(targetFrame)
      setShowHeatmap(true)
      setPlaying(false)
      setEtaHint(forecastTarget.eta)
    }
  }
  const range = useRef<HTMLInputElement>(null)
  const guideId = useId()
  const forecastId = useId()
  const frames = plan?.forecast.frames
  const maxFrame = (frames?.length ?? 49) - 1
  const frame = frames?.[frameIndex]
  const layer = FORECAST_LAYERS[forecastLayer]
  const scaleTop = layer.stops[layer.stops.length - 1]
  const hasForecast = Boolean(frames?.length && plan?.forecast.grid.active.length)
  const readingMissing = frame?.values.some(reading => reading?.[layer.index] == null)
  const allMissing = !frame?.values.some(reading => reading?.[layer.index] != null)

  useEffect(() => {
    if (!forecastTarget || targetFrame < 0) return
    range.current?.focus({ preventScroll: true })
    range.current?.scrollIntoView({ block: 'nearest' })
  }, [forecastTarget, targetFrame])

  useEffect(() => {
    if (!playing) return
    const timer = window.setInterval(() => setFrameIndex(index => (index + 1) % (maxFrame + 1)), 470)
    return () => window.clearInterval(timer)
  }, [playing, maxFrame])

  function toggleHeatmap() {
    if (showHeatmap) setPlaying(false)
    setShowHeatmap(!showHeatmap)
  }

  return (
    <section className="panel corridor-panel" aria-labelledby="corridor-title">
      <div className="panel-heading corridor-heading">
        <h2 id="corridor-title">Trip corridor</h2>
        <div className="corridor-actions">
          <button className="map-guide-trigger" type="button" popoverTarget={guideId}>
            <Info size={16} aria-hidden="true" /><span>Map guide</span>
          </button>
          <div className="map-guide" id={guideId} popover="auto">
            <div className="map-guide-heading">
              <h3>How to read the map</h3>
              <button className="icon-button" type="button" popoverTarget={guideId} popoverTargetAction="hide" aria-label="Close map guide">
                <X size={17} aria-hidden="true" />
              </button>
            </div>
            <dl>
              <div><dt>Route lines</dt><dd>Letters match route cards. Each segment shows risk at the truck’s estimated arrival.</dd></div>
              <div><dt>Weather field</dt><dd>The map shows one hour for the selected weather layer. Hatching marks a forecast gap.</dd></div>
            </dl>
          </div>
          <button className="overlay-toggle" type="button" aria-pressed={showHeatmap} onClick={toggleHeatmap} disabled={!hasForecast}>
            <Layers3 size={16} aria-hidden="true" /> <span>Weather overlay</span>
            <span className="toggle-track" aria-hidden="true"><span /></span>
          </button>
        </div>
      </div>
      <div className="map-frame">
        <Suspense fallback={<div className="map-loading"><Map size={28} /><span>Loading map…</span></div>}>
          <RouteMap
            plan={plan}
            selectedRouteId={selectedRouteId}
            selectedCheckpointId={selectedCheckpointId}
            forecastHour={frameIndex}
            forecastLayer={forecastLayer}
            showHeatmap={showHeatmap}
            onSelectRoute={onSelectRoute}
            onSelectCheckpoint={onSelectCheckpoint}
            onClearCheckpoint={onClearCheckpoint}
          />
        </Suspense>
        {plan && (
          <div className="map-legend" aria-label="Checkpoint risk legend">
            {RISK_LEVELS.map(risk => <span key={risk}><RiskDot risk={risk} /> {RISK_LABELS[risk]}</span>)}
          </div>
        )}
      </div>
      <div className="forecast">
        <div className="forecast-heading">
          <label htmlFor={forecastId}>Corridor forecast</label>
          {frame && <span className="forecast-time"><Clock size={14} aria-hidden="true" /> Map at {formatTime(frame.time, plan?.origin.timezone, true)}</span>}
        </div>
        <div className="forecast-controls">
          <button
            className="play-button"
            type="button"
            aria-label={playing ? 'Pause forecast' : 'Play forecast'}
            disabled={!hasForecast || !showHeatmap}
            onClick={() => {
              setPlaying(!playing)
              setEtaHint(null)
            }}
          >
            {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
          </button>
          <div className="forecast-track">
            <input
              id={forecastId}
              ref={range}
              type="range"
              min={0}
              max={maxFrame}
              step={1}
              value={frameIndex}
              style={{ '--progress': `${maxFrame > 0 ? frameIndex / maxFrame * 100 : 0}%` } as CSSProperties}
              aria-valuetext={`+${frame?.hour ?? frameIndex} hours${frame ? `, ${formatTime(frame.time, plan?.origin.timezone, true)}` : ''}`}
              disabled={!hasForecast || !showHeatmap}
              onChange={event => {
                setPlaying(false)
                setFrameIndex(Number(event.target.value))
                setEtaHint(null)
              }}
            />
            <div className="forecast-ticks" aria-hidden="true">
              {[0, 12, 24, 36, 48].map(hour => <span key={hour}>{hour}h</span>)}
            </div>
          </div>
        </div>
        <div className="forecast-layer-row">
          <fieldset className="forecast-layers" disabled={!hasForecast || !showHeatmap}>
            <legend className="sr-only">Weather variable</legend>
            {(['wind', 'rain', 'snow'] as const).map(item => (
              <label key={item} className="forecast-layer">
                <input type="radio" name="forecast-layer" className="sr-only" checked={forecastLayer === item}
                  onChange={() => setForecastLayer(item)} />
                <span>{FORECAST_LAYERS[item].label}</span>
              </label>
            ))}
          </fieldset>
          {hasForecast && showHeatmap && (
            <div className="forecast-scale" role="img" aria-label={`${layer.label} scale, ${layer.stops[0]} to ${scaleTop} and above ${layer.unit}`}>
              <span>{layer.unit}</span>
              <div className="forecast-scale-ramp" aria-hidden="true">
                <i style={{ backgroundImage: `linear-gradient(90deg,${layer.stops.map((stop, index) => `${FORECAST_PALETTE[index]} ${stop / scaleTop * 100}%`).join(',')})` }} />
                {layer.stops.map(stop => <b key={stop} style={{ left: `${stop / scaleTop * 100}%` }}>{stop}{stop === scaleTop && '+'}</b>)}
              </div>
            </div>
          )}
        </div>
        <div className="forecast-caption">
          <p className="forecast-note">
            <CloudRainWind size={15} aria-hidden="true" />
            {!plan ? 'Plan a trip to view the corridor forecast.' : !hasForecast ? 'Corridor forecast unavailable.' :
              showHeatmap && allMissing ? `No ${layer.label.toLowerCase()} forecast for this hour.` :
                etaHint ? `Checkpoint ETA ${formatTime(etaHint, plan.origin.timezone)} · nearest map hour shown.` :
                  'Route colors follow checkpoint ETAs.'}
          </p>
          {hasForecast && showHeatmap && readingMissing && <span className="forecast-missing"><i aria-hidden="true" /> Missing forecast</span>}
        </div>
      </div>
    </section>
  )
}

type ComparisonProps = {
  plan: Plan | null
  selectedRoute: Route | undefined
  onSelectRoute: (id: string) => void
}

export function RouteComparison({ plan, selectedRoute, onSelectRoute }: ComparisonProps) {
  const recommended = plan?.routes.find(route => route.id === plan.recommendedRouteId)
  const routes = plan?.routes ?? []
  const orderedRoutes = recommended ? [recommended, ...routes.filter(route => route.id !== recommended.id)] : routes
  const maxDistance = Math.max(1, ...routes.map(route => route.distanceMi))

  return (
    <section className="panel comparison-panel" aria-labelledby="compare-title">
      <div className="panel-heading">
        <h2 id="compare-title">Route comparison</h2>
        {routes.length > 0 && <span className="route-count">{routes.length} {routes.length === 1 ? 'route' : 'routes'}</span>}
      </div>
      {orderedRoutes.length ? (
        <div className="route-list">
          {orderedRoutes.map(route => {
            const isRecommended = recommended?.id === route.id
            const maximum = route.summary.maxRisk
            const values = exposureMiles(route)
            const description = isRecommended && plan ? recommendationReason(plan, route) :
              route.summary.noTravelMi > 0 ? `${formatMiles(route.summary.noTravelMi)} of forecast No Travel` :
                route.summary.unknownMi > 0 ? `${formatMiles(route.summary.unknownMi)} with unknown risk` :
                  `${RISK_LABELS[maximum]} maximum risk`
            return (
              <button
                type="button"
                key={route.id}
                className={`route-card${isRecommended ? ' is-recommended' : ''}${route.id === selectedRoute?.id ? ' is-selected' : ''}`}
                aria-pressed={route.id === selectedRoute?.id}
                onClick={() => onSelectRoute(route.id)}
              >
                {isRecommended && <span className="recommended-label"><Check size={13} strokeWidth={2.9} /> Recommended</span>}
                <span className="route-card-heading">
                  <strong><span className="route-letter" aria-label={`Route ${routeLetter(plan, route)}`}>{routeLetter(plan, route)}</span> {route.name}</strong>
                  <span className="route-trip"><b>{formatDuration(route.durationMinutes)}</b><span aria-hidden="true" />{formatMiles(route.distanceMi)}</span>
                </span>
                <span className="route-description">{description}</span>
                <span className="exposure-bar" aria-hidden="true">
                  {values.map((value, index) => value > 0 && <span key={RISK_LEVELS[index]} className={`risk-${RISK_LEVELS[index]}`} style={{ width: `${value / maxDistance * 100}%` }} />)}
                </span>
                <span className="exposure-values">
                  {values.map((value, index) => value > 0 && (
                    <span key={RISK_LEVELS[index]}><RiskDot risk={RISK_LEVELS[index]} /> {RISK_LABELS[RISK_LEVELS[index]]} {formatMiles(value)}</span>
                  ))}
                </span>
              </button>
            )
          })}
          <p className="exposure-scale">Shared exposure scale <span>0–{formatMiles(maxDistance)}</span></p>
        </div>
      ) : <p className="panel-empty">Your route options will appear here.</p>}
    </section>
  )
}

type CheckpointProps = {
  plan: Plan | null
  route: Route | undefined
  selectedCheckpointId: string | null
  onSelectCheckpoint: (routeId: string, checkpointId: string) => void
  onClearCheckpoint: () => void
  onShowForecast: (eta: string) => void
}

export function Checkpoints({ plan, route, selectedCheckpointId, onSelectCheckpoint, onClearCheckpoint, onShowForecast }: CheckpointProps) {
  const active = route?.checkpoints.find(checkpoint => checkpoint.id === selectedCheckpointId)
  const tableContainer = useRef<HTMLDivElement>(null)
  const frameIndex = active ? nearestForecastFrame(plan, active.eta) : -1
  const hasForecastAtEta = frameIndex >= 0 && Boolean(plan?.forecast.grid.active.length)

  useEffect(() => {
    if (!active?.id) return
    const container = tableContainer.current
    const row = container?.querySelector('tr.is-active')
    if (!container || !row) return
    const visible = container.getBoundingClientRect()
    const target = row.getBoundingClientRect()
    if (target.top < visible.top + 25 || target.bottom > visible.bottom) {
      container.scrollTop += target.top - visible.top - 40
    }
  }, [active?.id])

  function closeInspector() {
    onClearCheckpoint()
    tableContainer.current?.querySelector<HTMLButtonElement>('tr.is-active th button')?.focus({ preventScroll: true })
  }

  return (
    <section className="panel checkpoints-panel" aria-labelledby="checkpoints-title">
      <div className="panel-heading">
        <h2 id="checkpoints-title">ETA checkpoints</h2>
        {route && <span className="route-count">{route.checkpoints.length} points</span>}
      </div>
      {plan && route ? (
        <>
          <div className="checkpoint-route">
            <strong><span className="route-letter" aria-label={`Route ${routeLetter(plan, route)}`}>{routeLetter(plan, route)}</span> {route.name}</strong>
            <span><Clock size={13} aria-hidden="true" /> Arrive {formatTime(route.arrival, plan.destination.timezone, true)}</span>
          </div>
          {route.segments.length > 0 && (
            <div className="route-ribbon" role="img" aria-label={`Risk by mile for ${route.name}${active ? `, selected mile ${formatMileMarker(active.distanceMi)}` : ''}`}>
              <div className="route-ribbon-track" aria-hidden="true">
                {route.segments.map(segment => (
                  <i key={segment.startMi} className={`risk-${segment.risk}`}
                    style={{ flexGrow: segment.endMi - segment.startMi }} />
                ))}
                {active && <span className="route-ribbon-marker" style={{ left: `${active.distanceMi / route.distanceMi * 100}%` }} />}
              </div>
              <div className="route-ribbon-labels" aria-hidden="true"><span>0 mi</span><span>Risk by mile</span><span>{formatMiles(route.distanceMi)}</span></div>
            </div>
          )}
          {active && (
            <section className={`checkpoint-inspector risk-${active.risk}`} id="checkpoint-inspector"
              aria-labelledby="checkpoint-inspector-title" tabIndex={-1}>
              <div className="inspector-heading">
                <div>
                  <h3 id="checkpoint-inspector-title">Mile {formatMileMarker(active.distanceMi)}{active.label ? ` · ${active.label}` : ''}</h3>
                  <p>ETA {formatTime(active.eta, plan.origin.timezone, true)}</p>
                </div>
                <span className={`risk-label risk-${active.risk}`} aria-live="polite">{RISK_LABELS[active.risk]}</span>
                <button className="icon-button close-inspector" type="button" onClick={closeInspector} aria-label="Close checkpoint details">
                  <X size={17} aria-hidden="true" />
                </button>
              </div>
              <dl className="inspector-readings">
                <div><dt>Sustained wind</dt><dd>{formatReading(active.weather?.windMph)} <small>mph</small></dd></div>
                <div><dt>Rain</dt><dd>{formatReading(active.weather?.rainInHr)} <small>in/h</small></dd></div>
                <div><dt>Snow</dt><dd>{formatReading(active.weather?.snowInHr)} <small>in/h</small></dd></div>
                <div><dt>Load</dt><dd>{formatWeight(plan.weightLb)}</dd></div>
                <div className="inspector-stretch"><dt>Affected stretch</dt><dd>{formatMileMarker(active.startMi)}–{formatMiles(active.endMi)}</dd></div>
              </dl>
              {active.rule
                ? <p className="inspector-reason"><span>Rule applied</span> {active.rule}</p>
                : <p className="inspector-reason">{active.reason}</p>}
              {hasForecastAtEta && (
                <button type="button" className="show-forecast-button" onClick={() => onShowForecast(active.eta)}>
                  <Clock size={14} aria-hidden="true" /> Show on forecast <ChevronRight size={14} aria-hidden="true" />
                </button>
              )}
              {frameIndex < 0 && <p className="inspector-unavailable">ETA is outside the corridor forecast window.</p>}
            </section>
          )}
          <div className="checkpoint-table-wrap" role="region" aria-label="Scrollable ETA checkpoints" tabIndex={0} ref={tableContainer}>
            <table className="checkpoint-table">
              <thead><tr>
                <th scope="col">Mile</th><th scope="col">Arrival</th><th scope="col">Wind <small>mph</small></th>
                <th scope="col">Rain <small>in/h</small></th><th scope="col">Snow <small>in/h</small></th><th scope="col">Risk</th>
              </tr></thead>
              <tbody>
                {route.checkpoints.map(point => (
                  <tr key={point.id} className={point.id === selectedCheckpointId ? 'is-active' : undefined} onClick={() => onSelectCheckpoint(route.id, point.id)}>
                    <th scope="row">
                      <button type="button" aria-pressed={point.id === selectedCheckpointId} aria-label={`Show mile ${formatMileMarker(point.distanceMi)}, ${RISK_LABELS[point.risk]}`} onClick={event => {
                        event.stopPropagation()
                        onSelectCheckpoint(route.id, point.id)
                      }}>{formatMileMarker(point.distanceMi)}<ChevronRight size={12} aria-hidden="true" /></button>
                    </th>
                    <td>{formatTime(point.eta, plan.origin.timezone)}</td>
                    <td>{formatReading(point.weather?.windMph)}</td>
                    <td>{formatReading(point.weather?.rainInHr)}</td>
                    <td>{formatReading(point.weather?.snowInHr)}</td>
                    <td><span className={`risk-label risk-${point.risk}`}>{RISK_LABELS[point.risk]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : <p className="panel-empty">Select a route to inspect its forecast at each ETA.</p>}
    </section>
  )
}
