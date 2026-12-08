import { FORECAST_LAYERS, FORECAST_PALETTE } from './forecast';
import type { ForecastGrid, ForecastLayer, ForecastReading } from './types';

const MAX_TEXTURE_SIDE = 448;
const COLOR_STEPS = 512;
const MIN_KNOWN_ALPHA = 24;
const MAX_KNOWN_ALPHA = 175;

const rgbStops = FORECAST_PALETTE.map((color) => [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16)));
const ramps = new Map<ForecastLayer, Uint8ClampedArray>();

function ramp(layer: ForecastLayer) {
  const cached = ramps.get(layer);
  if (cached) return cached;
  const { stops } = FORECAST_LAYERS[layer];
  const colors = new Uint8ClampedArray((COLOR_STEPS + 1) * 3);
  const max = stops[stops.length - 1];
  let high = 1;
  for (let step = 0; step <= COLOR_STEPS; step += 1) {
    const value = step * max / COLOR_STEPS;
    while (high < stops.length - 1 && value > stops[high]) high += 1;
    const fraction = (value - stops[high - 1]) / (stops[high] - stops[high - 1]);
    for (let channel = 0; channel < 3; channel += 1) {
      const lowColor = rgbStops[high - 1][channel];
      colors[step * 3 + channel] = lowColor + fraction * (rgbStops[high][channel] - lowColor);
    }
  }
  ramps.set(layer, colors);
  return colors;
}

function axisSamples(cellCount: number, density: number) {
  return Array.from({ length: cellCount * density }, (_, pixel) => {
    const position = (pixel + 0.5) / density - 0.5;
    const left = Math.floor(position);
    const fraction = position - left;
    return [[Math.max(0, left), 1 - fraction], [Math.min(cellCount - 1, left + 1), fraction]] as const;
  });
}

export function createForecastTexture(grid: ForecastGrid) {
  const { columns, rows, active } = grid;
  const longest = Math.max(columns, rows);
  if (!active.length || !columns || !rows || longest > MAX_TEXTURE_SIDE) return null;
  const density = Math.min(14, Math.floor(MAX_TEXTURE_SIDE / longest));
  const canvas = document.createElement('canvas');
  canvas.width = columns * density;
  canvas.height = rows * density;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const image = context.createImageData(canvas.width, canvas.height);
  const samples = new Float64Array(columns * rows);
  const horizontal = axisSamples(columns, density);
  const vertical = axisSamples(rows, density);
  const cells = active.map((index) => ({ index, x: index % columns * density, y: Math.floor(index / columns) * density }));
  const [west, south, east, north] = grid.bounds;
  // Keep the source tile center inside Mercator's canonical world when the interval wraps.
  const shift = 360 * Math.floor(((west + east) / 2 + 180) / 360);
  const coordinates: [[number, number], [number, number], [number, number], [number, number]] = [
    [west - shift, north], [east - shift, north], [east - shift, south], [west - shift, south],
  ];

  function valueAt(x: number, y: number) {
    let total = 0;
    let coverage = 0;
    for (const [row, yWeight] of vertical[y]) {
      for (const [column, xWeight] of horizontal[x]) {
        const value = samples[row * columns + column];
        if (!Number.isFinite(value)) continue;
        const weight = xWeight * yWeight;
        total += value * weight;
        coverage += weight;
      }
    }
    return total / coverage;
  }

  return {
    canvas,
    coordinates,
    paint(values: readonly ForecastReading[], layer: ForecastLayer) {
      const { index: metric, stops } = FORECAST_LAYERS[layer];
      const max = stops[stops.length - 1];
      const colors = ramp(layer);
      samples.fill(NaN);
      active.forEach((index, slot) => { samples[index] = values[slot]?.[metric] ?? NaN; });

      const pixels = image.data;
      for (const cell of cells) {
        const missing = !Number.isFinite(samples[cell.index]);
        for (let y = cell.y; y < cell.y + density; y += 1) {
          for (let x = cell.x; x < cell.x + density; x += 1) {
            const offset = (y * canvas.width + x) * 4;
            if (missing) {
              pixels[offset] = 56;
              pixels[offset + 1] = 66;
              pixels[offset + 2] = 68;
              pixels[offset + 3] = (x + y) % 9 < 2 ? 162 : 32;
              continue;
            }
            // The containing cell supplies coverage; blending never fills a missing cell.
            const intensity = Math.max(0, Math.min(1, valueAt(x, y) / max));
            const color = Math.round(intensity * COLOR_STEPS) * 3;
            pixels[offset] = colors[color];
            pixels[offset + 1] = colors[color + 1];
            pixels[offset + 2] = colors[color + 2];
            pixels[offset + 3] = MIN_KNOWN_ALPHA + (MAX_KNOWN_ALPHA - MIN_KNOWN_ALPHA) * intensity;
          }
        }
      }
      context.putImageData(image, 0, 0);
    },
  };
}
