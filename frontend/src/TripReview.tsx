import { lazy, Suspense, useEffect, useId, useState } from 'react'
import type { CSSProperties } from 'react'
import { AlertTriangle, Check, ChevronRight, Clock, CloudRainWind, Layers3, Map, Pause, Play } from 'lucide-react'
import { exposureMiles, formatDuration, formatMiles, formatTime, recommendationReason, RISK_LABELS, RISK_LEVELS } from './planner'
import type { Plan, Risk, Route } from './types'

const RouteMap = lazy(() => import('./RouteMap'))

function RiskDot({ risk }: { risk: Risk }) {
  return <span className={`risk-dot risk-${risk}`} aria-hidden="true" />
}

type CorridorProps = {
  plan: Plan | null
  selectedRouteId: string | null
  selectedCheckpointId: string | null
  onSelectRoute: (id: string) => void
  onSelectCheckpoint: (routeId: string, id: string) => void
}

export function Corridor({ plan, selectedRouteId, selectedCheckpointId, onSelectRoute, onSelectCheckpoint }: CorridorProps) {
  const [forecastHour, setForecastHour] = useState(0)
  const [showHeatmap, setShowHeatmap] = useState(true)
  const [playing, setPlaying] = useState(false)
  const [forecastPlan, setForecastPlan] = useState(plan)
  if (forecastPlan !== plan) {
    setForecastPlan(plan)
    setForecastHour(0)
    setPlaying(false)
  }
  const forecastId = useId()
  const frame = plan?.forecast.frames[forecastHour]
  const hasForecast = Boolean(plan?.forecast.frames.some(item => item.points.length > 0))

  useEffect(() => {
    if (!playing) return
    const timer = window.setInterval(() => setForecastHour(hour => (hour + 1) % 49), 470)
    return () => window.clearInterval(timer)
  }, [playing])

  function toggleHeatmap() {
    if (showHeatmap) setPlaying(false)
    setShowHeatmap(!showHeatmap)
  }

  return (
    <section className="panel corridor-panel" aria-labelledby="corridor-title">
      <div className="panel-heading corridor-heading">
        <h2 id="corridor-title">Trip corridor</h2>
        <button className="overlay-toggle" type="button" aria-pressed={showHeatmap} onClick={toggleHeatmap} disabled={!hasForecast}>
          <Layers3 size={16} /> <span>Weather overlay</span>
          <span className="toggle-track" aria-hidden="true"><span /></span>
        </button>
      </div>
      <div className="map-frame">
        <Suspense fallback={<div className="map-loading"><Map size={28} /><span>Loading map…</span></div>}>
          <RouteMap
            plan={plan}
            selectedRouteId={selectedRouteId}
            selectedCheckpointId={selectedCheckpointId}
            forecastHour={forecastHour}
            showHeatmap={showHeatmap}
            onSelectRoute={onSelectRoute}
            onSelectCheckpoint={onSelectCheckpoint}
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
          {frame && <span className="forecast-time"><Clock size={14} /> {formatTime(frame.time, plan?.origin.timezone, true)}</span>}
        </div>
        <div className="forecast-controls">
          <button
            className="play-button"
            type="button"
            aria-label={playing ? 'Pause forecast' : 'Play forecast'}
            disabled={!hasForecast || !showHeatmap}
            onClick={() => setPlaying(!playing)}
          >
            {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
          </button>
          <div className="forecast-track">
            <input
              id={forecastId}
              type="range"
              min={0}
              max={48}
              step={1}
              value={forecastHour}
              style={{ '--progress': `${forecastHour / 48 * 100}%` } as CSSProperties}
              aria-valuetext={`+${forecastHour} hours${frame ? `, ${formatTime(frame.time, plan?.origin.timezone, true)}` : ''}`}
              disabled={!hasForecast || !showHeatmap}
              onChange={event => {
                setPlaying(false)
                setForecastHour(Number(event.target.value))
              }}
            />
            <div className="forecast-ticks" aria-hidden="true">
              {[0, 12, 24, 36, 48].map(hour => <span key={hour}>{hour}h</span>)}
            </div>
          </div>
        </div>
        <div className="forecast-caption">
          <p className="forecast-note">
            <CloudRainWind size={15} aria-hidden="true" />
            {!plan ? 'Plan a trip to view the corridor forecast.' : !hasForecast ? 'Corridor forecast unavailable.' :
              showHeatmap && !frame?.points.length ? 'Weather data is missing for this forecast hour.' :
                'Checkpoint colors use the truck’s ETA.'}
          </p>
          {hasForecast && showHeatmap && <span className="forecast-key" aria-label="Forecast intensity from lower to higher">Lower <i aria-hidden="true" /> Higher intensity</span>}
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
  const fastest = Math.min(...routes.map(route => route.durationMinutes))

  return (
    <section className="panel comparison-panel" aria-labelledby="compare-title">
      <div className="panel-heading">
        <h2 id="compare-title">Route comparison</h2>
        {routes.length > 0 && <span className="route-count">{routes.length} {routes.length === 1 ? 'route' : 'routes'}</span>}
      </div>
      {plan && !recommended && (
        <div className="no-recommendation" role="status">
          <AlertTriangle size={18} />
          <div><strong>No route recommended</strong><p>Every route has No travel conditions or missing forecast data.</p></div>
        </div>
      )}
      {orderedRoutes.length ? (
        <div className="route-list">
          {orderedRoutes.map(route => {
            const isRecommended = recommended?.id === route.id
            const maximum = route.summary.maxRisk
            const values = exposureMiles(route)
            const tradeoff = Math.round(route.durationMinutes - fastest)
            const description = isRecommended && plan ? recommendationReason(plan, route) :
              route.summary.noTravelMi > 0 ? `${formatMiles(route.summary.noTravelMi)} with No travel conditions` :
                route.summary.unknownMi > 0 ? `${formatMiles(route.summary.unknownMi)} with missing forecast` :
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
                  <strong>{route.name}</strong>
                  <span className="route-trip"><b>{formatDuration(route.durationMinutes)}</b><span aria-hidden="true" />{formatMiles(route.distanceMi)}</span>
                </span>
                <span className="route-description">
                  {description}{isRecommended && tradeoff > 0 && ` +${tradeoff} min vs. fastest.`}
                </span>
                <span className="exposure-bar" aria-hidden="true">
                  {values.map((value, index) => value > 0 && <span key={RISK_LEVELS[index]} className={`risk-${RISK_LEVELS[index]}`} style={{ flexGrow: value }} />)}
                </span>
                <span className="exposure-values">
                  {values.map((value, index) => value > 0 && (
                    <span key={RISK_LEVELS[index]}><RiskDot risk={RISK_LEVELS[index]} /> {RISK_LABELS[RISK_LEVELS[index]]} {formatMiles(value)}</span>
                  ))}
                </span>
              </button>
            )
          })}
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
}

export function Checkpoints({ plan, route, selectedCheckpointId, onSelectCheckpoint }: CheckpointProps) {
  const active = route?.checkpoints.find(checkpoint => checkpoint.id === selectedCheckpointId)
  return (
    <section className="panel checkpoints-panel" aria-labelledby="checkpoints-title">
      <div className="panel-heading">
        <h2 id="checkpoints-title">ETA checkpoints</h2>
        {route && <span className="route-count">{route.checkpoints.length} points</span>}
      </div>
      {plan && route ? (
        <>
          <div className="checkpoint-route">
            <strong>{route.name}</strong>
            <span><Clock size={13} aria-hidden="true" /> {formatTime(route.arrival, plan.destination.timezone, true)}</span>
          </div>
          {active && (
            <div className={`checkpoint-reason risk-${active.risk}`} aria-live="polite">
              <RiskDot risk={active.risk} /><span><strong>{active.label ?? formatMiles(active.distanceMi)}</strong> · {active.reason}</span>
            </div>
          )}
          <div className="checkpoint-table-wrap" role="region" aria-label="Scrollable ETA checkpoints" tabIndex={0}>
            <table className="checkpoint-table">
              <thead><tr>
                <th scope="col">Mile</th><th scope="col">Arrival</th><th scope="col">Wind <small>mph</small></th>
                <th scope="col">Rain <small>in/h</small></th><th scope="col">Snow <small>in/h</small></th><th scope="col">Risk</th>
              </tr></thead>
              <tbody>
                {route.checkpoints.map(point => (
                  <tr key={point.id} className={point.id === selectedCheckpointId ? 'is-active' : undefined} onClick={() => onSelectCheckpoint(route.id, point.id)}>
                    <th scope="row">
                      <button type="button" aria-pressed={point.id === selectedCheckpointId} aria-label={`Show mile ${point.distanceMi}, ${RISK_LABELS[point.risk]}`} onClick={event => {
                        event.stopPropagation()
                        onSelectCheckpoint(route.id, point.id)
                      }}>{Number(point.distanceMi.toFixed(1))}<ChevronRight size={12} aria-hidden="true" /></button>
                    </th>
                    <td>{formatTime(point.eta, plan.origin.timezone)}</td>
                    <td>{point.weather?.windMph.toFixed(1) ?? '—'}</td>
                    <td>{point.weather?.rainInHr.toFixed(2) ?? '—'}</td>
                    <td>{point.weather?.snowInHr.toFixed(2) ?? '—'}</td>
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
