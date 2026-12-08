import { expect, test } from '@playwright/test'
import { createForecastTexture } from '../src/forecast-texture'
import type { ForecastReading } from '../src/types'

test('physical color is independent of density and missing cells stay distinct from uncovered space', () => {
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
    const values: ForecastReading[] = [[35, 0.4, 0], [35, 0.4, 0], [null, 0.4, 0], [35, 0.4, 0], [35, 0.4, 0], [35, 0.4, 0]]

    texture.paint(values, 'wind')
    expect(center(0, 0)).toEqual(center(3, 2))
    expect(pixel(cellSize * 2 - 1, 3)).toEqual(center(3, 2))
    expect(center(3, 0)).toEqual([0, 0, 0, 0])
    const hatch = Array.from({ length: cellSize }, (_, offset) => pixel(2 * cellSize + offset, 4)[3])
    expect(new Set(hatch).size).toBeGreaterThan(1)
    expect(Math.min(...hatch)).toBeGreaterThan(0)

    texture.paint(values, 'rain')
    expect(center(2, 0)).toEqual(center(3, 2))
    expect(center(3, 0)).toEqual([0, 0, 0, 0])
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
