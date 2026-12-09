import type { ForecastLayer } from './types'

type LayerScale = {
  label: string
  unit: string
  index: 0 | 1 | 2
  stops: readonly [number, number, number, number, number]
  palette: readonly [string, string, string, string, string]
  alpha: readonly [number, number, number, number, number]
}

export const FORECAST_LAYERS = {
  wind: {
    label: 'Wind', unit: 'mph', index: 0, stops: [0, 25, 35, 45, 55],
    palette: ['#e8f1f6', '#a7c2d8', '#6494b4', '#32658e', '#1c3d65'], alpha: [0, 46, 90, 140, 195],
  },
  rain: {
    label: 'Rain', unit: 'in/h', index: 1, stops: [0, 0.1, 0.25, 0.5, 1],
    palette: ['#e2fcf8', '#8bd9da', '#35a8be', '#087588', '#124365'], alpha: [0, 78, 127, 176, 213],
  },
  snow: {
    label: 'Snow', unit: 'in/h', index: 2, stops: [0, 0.5, 1, 2, 3],
    palette: ['#f0eefc', '#c3bcf4', '#9c8ae3', '#745bc3', '#4c3788'], alpha: [0, 63, 115, 165, 205],
  },
} as const satisfies Record<ForecastLayer, LayerScale>
