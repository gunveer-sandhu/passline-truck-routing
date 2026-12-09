export type Risk = 'low' | 'moderate' | 'high' | 'severe' | 'no_travel' | 'unknown'
export type Weather = { windMph: number | null; rainInHr: number | null; snowInHr: number | null }
export type Place = { id?: string; label: string; lat: number; lon: number; timezone?: string }
export type Spacing = 10 | 25 | 50

export type Checkpoint = {
  id: string
  lat: number
  lon: number
  distanceMi: number
  startMi: number
  endMi: number
  eta: string
  risk: Risk
  reason: string
  weather: Weather | null
  label?: string
  rule?: string
}

export type Segment = {
  risk: Risk
  geometry: [number, number][]
  startMi: number
  endMi: number
  checkpointIds: string[]
}

export type Route = {
  id: string
  name: string
  distanceMi: number
  durationMinutes: number
  arrival: string
  geometry: [number, number][]
  checkpoints: Checkpoint[]
  segments: Segment[]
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

export type RankingValues = {
  severeMi: number
  highMi: number
  averageRisk: number
  durationMinutes: number
}

export type ForecastLayer = 'wind' | 'rain' | 'snow'
export type ForecastReading = [number | null, number | null, number | null] | null
export type ForecastGrid = {
  bounds: [west: number, south: number, east: number, north: number]
  columns: number
  rows: number
  active: number[]
}
export type ForecastFrame = { hour: number; time: string; values: ForecastReading[] }
export type Sample = { scenario: 'washington' | 'no-safe-route' | 'mountain-snow' | 'passing-rain'; departureOffsetHours: 0 | 12 }

export type Plan = PlanRequest & {
  mode: 'live' | 'demo'
  recommendedRouteId: string | null
  recommendationCriterion?: 'only' | 'severeMi' | 'highMi' | 'averageRisk' | 'duration' | 'tie' | null
  ranking?: { eligibleRouteIds: string[]; comparedRouteId: string | null; values: Record<string, RankingValues> }
  routes: Route[]
  forecast: { start: string; grid: ForecastGrid; frames: ForecastFrame[] }
  sample?: Sample
  warnings: string[]
}
