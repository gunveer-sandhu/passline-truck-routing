import type { ForecastLayer } from './types'

export const FORECAST_PALETTE = ['#e5f1fa', '#94bee3', '#708aca', '#514b9e', '#381d65'] as const

export const FORECAST_LAYERS = {
  wind: { label: 'Wind', unit: 'mph', index: 0, stops: [0, 25, 35, 45, 55] },
  rain: { label: 'Rain', unit: 'in/h', index: 1, stops: [0, 0.1, 0.25, 0.5, 1] },
  snow: { label: 'Snow', unit: 'in/h', index: 2, stops: [0, 0.5, 1, 2, 3] },
} as const satisfies Record<ForecastLayer, { label: string; unit: string; index: 0 | 1 | 2; stops: readonly number[] }>
