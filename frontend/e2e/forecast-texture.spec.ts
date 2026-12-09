import { expect, test } from '@playwright/test'
import { createForecastTexture } from '../src/forecast-texture'
import type { ForecastReading } from '../src/types'

test('forecast colors stay physical as coverage edges fade and missing cells remain visible', () => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let pixels = new Uint8ClampedArray()
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: ({ data }: { data: Uint8ClampedArray<ArrayBuffer> }) => { pixels = data },
    }),
  }

  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => canvas } })
  try {
    const columns = 4
    const texture = createForecastTexture({ bounds: [-123, 46, -116, 48], columns, rows: 3, active: [0, 1, 2, 4, 5, 11] })
    if (!texture) throw new Error('Expected an available forecast texture')
    const cellSize = canvas.width / columns
    const pixel = (x: number, y: number) => {
      const index = (y * canvas.width + x) * 4
      return Array.from(pixels.slice(index, index + 4))
    }
    const middle = Math.floor(cellSize / 2)
    const center = (column: number, row: number) => pixel(column * cellSize + middle, row * cellSize + middle)
    const reading: ForecastReading = [35, 0.4, 1.4]
    const values: ForecastReading[] = [reading, reading, [null, 0.4, 1.4], reading, reading, reading]

    texture.paint(values, 'wind')
    const wind = center(0, 0)
    expect(wind).toEqual(center(3, 2))
    expect(pixel(cellSize - 1, middle)).toEqual(wind)
    expect(pixel(cellSize, middle)).toEqual(wind)
    const approachToEdge = Array.from({ length: cellSize - middle }, (_, step) => pixel(cellSize + middle + step, cellSize + middle))
    const faded = approachToEdge.filter((point) => point[3] > 0 && point[3] < wind[3])
    expect(faded.length).toBeGreaterThan(1)
    for (const point of faded) expect(point.slice(0, 3)).toEqual(wind.slice(0, 3))
    const edgeOpacity = approachToEdge.map((point) => point[3])
    expect(edgeOpacity).toEqual([...edgeOpacity].sort((a, b) => b - a))
    expect(pixel(cellSize * 2, cellSize + middle)).toEqual([0, 0, 0, 0])
    expect(center(3, 0)).toEqual([0, 0, 0, 0])
    const hatch = Array.from({ length: middle + 1 }, (_, offset) => pixel(2 * cellSize + offset, middle)[3])
    expect(new Set(hatch).size).toBeGreaterThan(1)
    expect(Math.min(...hatch)).toBeGreaterThan(0)

    const paintWindPair = (left: number, right: number) => {
      const west: ForecastReading = [left, 0, 0]
      const east: ForecastReading = [right, 0, 0]
      texture.paint([west, east, null, west, east, east], 'wind')
      return Math.max(pixel(cellSize - 1, middle)[3], pixel(cellSize, middle)[3])
    }
    const lowerWind = paintWindPair(32, 32)
    expect(paintWindPair(28, 32)).toBeLessThanOrEqual(lowerWind)
    expect(paintWindPair(33, 37)).toBeGreaterThan(wind[3] + 10)

    texture.paint(values, 'rain')
    const rain = center(0, 0)
    const isolatedRain = center(3, 2)
    const rainAtMissingWind = center(2, 0)
    expect(isolatedRain.slice(0, 3)).toEqual(rain.slice(0, 3))
    expect(rainAtMissingWind.slice(0, 3)).toEqual(rain.slice(0, 3))
    expect(rainAtMissingWind[3]).toBeGreaterThan(0)
    expect(isolatedRain[3]).toBeGreaterThan(0)
    expect(isolatedRain[3]).toBeLessThan(rain[3])
    const rainSeam = [pixel(cellSize - 1, middle)[3], pixel(cellSize, middle)[3]]
    expect(Math.min(...rainSeam)).toBeGreaterThan(isolatedRain[3])
    expect(Math.abs(rainSeam[0] - rainSeam[1])).toBeLessThanOrEqual(5)
    expect(center(3, 0)).toEqual([0, 0, 0, 0])

    texture.paint(values, 'snow')
    const snow = center(2, 0)
    expect(center(3, 0)).toEqual([0, 0, 0, 0])
    expect([wind, rain, snow].every((point) => point[3] > 0)).toBe(true)
    expect(new Set([wind, rain, snow].map((point) => point.slice(0, 3).join(','))).size).toBe(3)
    const snowInterior = new Set<string>()
    for (let y = 0; y < cellSize; y += 1) {
      for (let x = 0; x < 2 * cellSize; x += 1) {
        const point = pixel(x, y)
        if (point[3] === snow[3]) snowInterior.add(point.slice(0, 3).join(','))
      }
    }
    expect(snowInterior.size).toBeGreaterThan(1)

    const dry: ForecastReading[] = values.map((value) => [value?.[0] ?? null, 0, 0])
    for (const layer of ['rain', 'snow'] as const) {
      texture.paint(dry, layer)
      expect(center(2, 0)[3]).toBe(0)
      expect(center(3, 2)[3]).toBe(0)
    }
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
