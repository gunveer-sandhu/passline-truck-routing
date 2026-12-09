import { FORECAST_LAYERS } from './forecast';
import type { ForecastGrid, ForecastLayer, ForecastReading } from './types';

const MAX_TEXTURE_SIDE = 448;
const COLOR_STEPS = 512;
const windContours = FORECAST_LAYERS.wind.stops.slice(1, -1);
const ramps = new Map<ForecastLayer, Uint8ClampedArray>();

function ramp(layer: ForecastLayer) {
  const cached = ramps.get(layer);
  if (cached) return cached;
  const { stops, palette, alpha } = FORECAST_LAYERS[layer];
  const rgbaStops = palette.map((color, index) => [...[1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16)), alpha[index]]);
  const colors = new Uint8ClampedArray((COLOR_STEPS + 1) * 4);
  const max = stops[stops.length - 1];
  let high = 1;
  for (let step = 0; step <= COLOR_STEPS; step += 1) {
    const value = step * max / COLOR_STEPS;
    while (high < stops.length - 1 && value > stops[high]) high += 1;
    const fraction = (value - stops[high - 1]) / (stops[high] - stops[high - 1]);
    for (let channel = 0; channel < 4; channel += 1) {
      const lowColor = rgbaStops[high - 1][channel];
      colors[step * 4 + channel] = lowColor + fraction * (rgbaStops[high][channel] - lowColor);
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

type Cell = { index: number; x: number; y: number };

function footprintMask(cells: Cell[], columns: number, rows: number, density: number) {
  const width = columns * density;
  const mask = new Uint8ClampedArray(width * rows * density);
  const active = new Set(cells.map(({ index }) => index));
  const contains = (column: number, row: number) => column >= 0 && column < columns
    && row >= 0 && row < rows && active.has(row * columns + column);
  // Feather only on the inside, and keep even-density center texels at full opacity.
  const feather = Math.min(density * 0.42, Math.floor((density - 1) / 2) + 0.5);
  const featherSq = feather * feather;
  for (const cell of cells) {
    const column = cell.index % columns;
    const row = Math.floor(cell.index / columns);
    const exposed: [number, number][] = [];
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (contains(column + dx, row + dy)) continue;
        // An exposed side already covers its neighboring corners.
        if (dx && dy && (!contains(column + dx, row) || !contains(column, row + dy))) continue;
        exposed.push([dx, dy]);
      }
    }
    for (let y = 0; y < density; y += 1) {
      for (let x = 0; x < density; x += 1) {
        let coverage = 1;
        for (const [dx, dy] of exposed) {
          const horizontal = dx < 0 ? x + 0.5 : dx > 0 ? density - x - 0.5 : 0;
          const vertical = dy < 0 ? y + 0.5 : dy > 0 ? density - y - 0.5 : 0;
          const distanceSq = horizontal * horizontal + vertical * vertical;
          if (distanceSq >= featherSq) continue;
          const fraction = Math.sqrt(distanceSq) / feather;
          coverage *= fraction * fraction * (3 - 2 * fraction);
        }
        mask[(cell.y + y) * width + cell.x + x] = 255 * coverage;
      }
    }
  }
  return mask;
}

function rainFootprint(cells: Cell[], columns: number, rows: number, density: number, mask: Uint8ClampedArray) {
  const width = columns * density;
  const sigma = 0.8 * density;
  const radius = Math.ceil(2.5 * sigma);
  const kernel = Array.from({ length: radius * 2 + 1 }, (_, index) => {
    const distance = (index - radius) / sigma;
    return Math.exp(-0.5 * distance * distance);
  });
  const total = kernel.reduce((sum, weight) => sum + weight, 0);
  // Aggregate the Gaussian texel weights by neighboring grid cell before either pass.
  const weights = Array.from({ length: density }, (_, pixel) => {
    const byCell = new Map<number, number>();
    kernel.forEach((weight, index) => {
      const cell = Math.floor((pixel + index - radius) / density);
      byCell.set(cell, (byCell.get(cell) ?? 0) + weight / total);
    });
    return [...byCell];
  });
  const active = new Set(cells.map(({ index }) => index));
  const acrossRows = new Float32Array(width * rows);
  for (let row = 0; row < rows; row += 1) {
    for (let x = 0; x < width; x += 1) {
      const column = Math.floor(x / density);
      let fraction = 0;
      for (const [offset, weight] of weights[x % density]) {
        const neighbor = column + offset;
        if (neighbor >= 0 && neighbor < columns && active.has(row * columns + neighbor)) fraction += weight;
      }
      acrossRows[row * width + x] = fraction;
    }
  }
  const smoothed = new Uint8ClampedArray(mask.length);
  for (const cell of cells) {
    const row = Math.floor(cell.index / columns);
    for (let y = 0; y < density; y += 1) {
      for (let x = cell.x; x < cell.x + density; x += 1) {
        let fraction = 0;
        for (const [offset, weight] of weights[y]) {
          const neighbor = row + offset;
          if (neighbor >= 0 && neighbor < rows) fraction += acrossRows[neighbor * width + x] * weight;
        }
        const pixel = (cell.y + y) * width + x;
        // A broader taper softens filled rain bands while retaining isolated observations.
        smoothed[pixel] = mask[pixel] * Math.min(1, 0.10 + 0.90 * (fraction / 0.91) ** 4);
      }
    }
  }
  return smoothed;
}

function contourStrength(speed: number, neighbor: number) {
  if (!Number.isFinite(neighbor)) return 0;
  const low = Math.min(speed, neighbor);
  const high = Math.max(speed, neighbor);
  let strength = 0;
  for (const stop of windContours) {
    if (low < stop && high >= stop) strength = Math.max(strength, 1 - Math.abs(speed - stop) / (high - low));
  }
  return strength;
}

export function createForecastTexture(grid: ForecastGrid) {
  const { columns, rows, active } = grid;
  const longest = Math.max(columns, rows);
  if (!active.length || !columns || !rows || longest > MAX_TEXTURE_SIDE) return null;
  const density = Math.min(14, Math.floor(MAX_TEXTURE_SIDE / longest));
  const canvas = document.createElement('canvas');
  const width = columns * density;
  const height = rows * density;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const image = context.createImageData(width, height);
  const samples = new Float64Array(columns * rows);
  const horizontal = axisSamples(columns, density);
  const vertical = axisSamples(rows, density);
  const cells = active.map((index) => ({ index, x: index % columns * density, y: Math.floor(index / columns) * density }));
  const mask = footprintMask(cells, columns, rows, density);
  let rainMask: Uint8ClampedArray | null = null;
  const windSpeeds = new Float32Array(mask.length);
  const centerStart = Math.floor((density - 1) / 2);
  const centerEnd = Math.floor(density / 2);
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
      const layerMask = layer === 'rain' ? (rainMask ??= rainFootprint(cells, columns, rows, density, mask)) : mask;
      samples.fill(NaN);
      active.forEach((index, slot) => { samples[index] = values[slot]?.[metric] ?? NaN; });
      if (layer === 'wind') windSpeeds.fill(NaN);

      const pixels = image.data;
      for (const cell of cells) {
        const missing = !Number.isFinite(samples[cell.index]);
        for (let y = cell.y; y < cell.y + density; y += 1) {
          for (let x = cell.x; x < cell.x + density; x += 1) {
            const pixel = y * width + x;
            const offset = pixel * 4;
            const coverage = mask[pixel] / 255;
            if (missing) {
              pixels[offset] = 56;
              pixels[offset + 1] = 66;
              pixels[offset + 2] = 68;
              pixels[offset + 3] = ((x + y) % 9 < 2 ? 162 : 32) * coverage;
              continue;
            }
            // The containing cell supplies coverage; blending never fills a missing cell.
            const value = valueAt(x, y);
            if (layer === 'wind') windSpeeds[pixel] = value;
            const intensity = Math.max(0, Math.min(1, value / max));
            const color = Math.round(intensity * COLOR_STEPS) * 4;
            const alpha = colors[color + 3];
            let grain = 0;
            if (layer === 'snow' && alpha > 40) {
              const column = x - cell.x;
              const row = y - cell.y;
              const center = column >= centerStart && column <= centerEnd && row >= centerStart && row <= centerEnd;
              // A static grain survives scrubbing without shifting or suggesting motion.
              if (!center && (x * 73 + y * 151 + x * y * 19) % 43 === 0) grain = Math.min(0.3, (alpha - 40) / 200);
            }
            pixels[offset] = colors[color] + (255 - colors[color]) * grain;
            pixels[offset + 1] = colors[color + 1] + (255 - colors[color + 1]) * grain;
            pixels[offset + 2] = colors[color + 2] + (255 - colors[color + 2]) * grain;
            pixels[offset + 3] = alpha * layerMask[pixel] / 255;
          }
        }
      }
      if (layer === 'wind') {
        for (const cell of cells) {
          if (!Number.isFinite(samples[cell.index])) continue;
          for (let y = cell.y; y < cell.y + density; y += 1) {
            for (let x = cell.x; x < cell.x + density; x += 1) {
              const pixel = y * width + x;
              const speed = windSpeeds[pixel];
              // Adjacent values must cross a labeled speed to draw an equal-speed line.
              const strength = Math.max(
                x > 0 ? contourStrength(speed, windSpeeds[pixel - 1]) : 0,
                x + 1 < width ? contourStrength(speed, windSpeeds[pixel + 1]) : 0,
                contourStrength(speed, windSpeeds[pixel - width]),
                contourStrength(speed, windSpeeds[pixel + width]),
              );
              const alphaOffset = pixel * 4 + 3;
              pixels[alphaOffset] += strength * 52 * mask[pixel] / 255;
            }
          }
        }
      }
      context.putImageData(image, 0, 0);
    },
  };
}
