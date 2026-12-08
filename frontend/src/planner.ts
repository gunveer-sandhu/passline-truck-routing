import { Temporal } from '@js-temporal/polyfill'
import type { Plan, Risk, Route } from './types'

export const RISK_LEVELS = ['low', 'moderate', 'high', 'severe', 'no_travel', 'unknown'] as const

export const RISK_LABELS: Record<Risk, string> = {
  low: 'Low',
  moderate: 'Moderate',
  high: 'High',
  severe: 'Severe',
  no_travel: 'No Travel',
  unknown: 'Unknown',
}

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
export const formatMileMarker = (miles: number) => number.format(miles)
export const formatMiles = (miles: number) => miles > 0 && miles < 0.05 ? '<0.1 mi' : `${formatMileMarker(miles)} mi`
export const formatWeight = (pounds: number) => `${number.format(pounds)} lb`
export const formatReading = (value: number | null | undefined) => value == null ? '—' : String(value)

export function routeLetter(plan: Plan | null, route: Route) {
  const index = plan?.routes.findIndex(item => item.id === route.id) ?? -1
  return index >= 0 ? String.fromCharCode(65 + index) : ''
}

export function nearestForecastFrame(plan: Plan | null, eta: string) {
  const frames = plan?.forecast.frames
  if (!frames?.length) return -1
  const time = Date.parse(eta)
  if (!Number.isFinite(time) || time < Date.parse(frames[0].time) || time > Date.parse(frames[frames.length - 1].time)) return -1
  return frames.reduce((best, frame, index) => {
    return Math.abs(Date.parse(frame.time) - time) < Math.abs(Date.parse(frames[best].time) - time) ? index : best
  }, 0)
}

export function formatDuration(minutes: number) {
  const total = Math.round(minutes)
  const hours = Math.floor(total / 60)
  const remainder = total % 60
  if (!hours) return `${remainder}m`
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`
}

export function localDeparture(timezone: string | undefined) {
  return departureField(Temporal.Now.instant().add({ hours: 1 }).toString(), timezone)
}

export function departureField(instant: string, timezone: string | undefined) {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timezone || Temporal.Now.timeZoneId())
    .toPlainDateTime().round({ smallestUnit: 'minute', roundingMode: 'ceil' }).toString({ smallestUnit: 'minute' })
}

export function toInstant(departure: string, timezone: string | undefined) {
  return Temporal.PlainDateTime.from(departure)
    .toZonedDateTime(timezone || Temporal.Now.timeZoneId(), { disambiguation: 'reject' })
    .toInstant().toString()
}

export function formatTime(value: string, timezone?: string, includeDate = false) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    ...(includeDate ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(value))
}

export function formatZone(timezone: string | undefined) {
  if (!timezone) return 'device time'
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'shortGeneric' })
    .formatToParts().find(part => part.type === 'timeZoneName')
  return zone?.value ?? 'origin time'
}

export function exposureMiles(route: Route) {
  const result = route.summary
  return [result.lowMi, result.moderateMi, result.highMi, result.severeMi, result.noTravelMi, result.unknownMi]
}

export function recommendationReason(plan: Plan, route: Route) {
  const eligible = plan.routes.filter(({ summary }) => summary.noTravelMi === 0 && summary.unknownMi === 0)
  if (plan.recommendationCriterion === 'only' || eligible.length === 1) {
    if (plan.routes.length === 1) return 'Only route returned with a complete forecast.'
    if (plan.routes.some(({ summary }) => summary.noTravelMi > 0)) return 'Only eligible route. Other options have forecast No Travel stretches or missing weather.'
    return 'Only eligible route with a complete forecast.'
  }
  switch (plan.recommendationCriterion) {
    case 'severeMi': return 'Fewest Severe miles among eligible routes.'
    case 'highMi': return 'Fewest High-risk miles among eligible routes tied on Severe miles.'
    case 'averageRisk': return 'Lowest average weather risk among tied, eligible routes.'
    case 'duration': return 'Fastest eligible route among options with equal exposure.'
    case 'tie': return 'Shares the lowest weather exposure and drive time among eligible routes.'
    default: return route.summary.severeMi === 0 ? 'No Severe miles on the recommended route.' : 'Best ranked by weather exposure and drive time.'
  }
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...options.headers } })
  let data: T & { error?: { message?: string } }
  try {
    data = await response.json()
  } catch {
    throw new Error('The planner service is temporarily unavailable. Please try again.')
  }
  if (!response.ok) throw new Error(data.error?.message ?? 'The planner could not complete this request.')
  return data
}
