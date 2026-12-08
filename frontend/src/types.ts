export type Risk = 'low' | 'moderate' | 'high' | 'severe' | 'no_travel' | 'unknown'
export type Weather = { windMph: number; rainInHr: number; snowInHr: number }
export type Place = { id?: string; label: string; lat: number; lon: number; timezone?: string }
export type Spacing = 10 | 25 | 50

export type Checkpoint = {
  id: string
  lat: number
  lon: number
  distanceMi: number
  eta: string
  risk: Risk
  reason: string
  weather: Weather | null
  label?: string
}

export type Route = {
  id: string
  name: string
  distanceMi: number
  durationMinutes: number
  arrival: string
  geometry: [number, number][]
  checkpoints: Checkpoint[]
  segments: { risk: Risk; geometry: [number, number][] }[]
  summary: {
    lowMi: number
    moderateMi: number
    highMi: number
    severeMi: number
    noTravelMi: number
    unknownMi: number
    averageRisk: number | null
    maxRisk: Risk
  }
}

export type PlanRequest = {
  origin: Place
  destination: Place
  departure: string
  weightLb: number
  spacingMi: Spacing
}

export type Plan = PlanRequest & {
  mode: 'live' | 'demo'
  recommendedRouteId: string | null
  recommendationCriterion?: 'only' | 'severeMi' | 'highMi' | 'averageRisk' | 'duration' | 'tie' | null
  routes: Route[]
  forecast: { start: string; frames: { hour: number; time: string; points: [number, number, number][] }[] }
  warnings: string[]
}
