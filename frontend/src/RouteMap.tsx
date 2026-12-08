import { Crosshair, MapPin, Minus, Plus } from 'lucide-react';
import maplibre, {
  type CanvasSource,
  type ExpressionSpecification,
  type GeoJSONSource,
  type Map as MapView,
  type Point as PixelPoint,
  type StyleSpecification,
} from 'maplibre-gl';
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createForecastTexture } from './forecast-texture';
import { formatTime, RISK_LABELS, routeLetter } from './planner';
import type { Checkpoint, ForecastLayer, Plan, Risk, Route } from './types';
import 'maplibre-gl/dist/maplibre-gl.css';
import './route-map.css';

type RouteMapProps = {
  plan: Plan | null;
  selectedRouteId: string | null;
  selectedCheckpointId: string | null;
  forecastHour: number;
  forecastLayer: ForecastLayer;
  showHeatmap: boolean;
  onSelectRoute: (id: string) => void;
  onSelectCheckpoint: (routeId: string, id: string) => void;
  onClearCheckpoint?: () => void;
};

type Coordinate = [number, number];

const RISK_COLORS: Record<Risk, string> = {
  low: '#177d6d',
  moderate: '#aa6d10',
  high: '#c04c21',
  severe: '#b62847',
  no_travel: '#762950',
  unknown: '#68767b',
};

const BASEMAP = 'https://tiles.versatiles.org/assets/styles/muted/style.json';
const INITIAL_CENTER: [number, number] = [-98.5, 39.8];
const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };
const RISK_COLOR: ExpressionSpecification = [
  'match', ['get', 'risk'], 'low', RISK_COLORS.low, 'moderate', RISK_COLORS.moderate,
  'high', RISK_COLORS.high, 'severe', RISK_COLORS.severe, 'no_travel', RISK_COLORS.no_travel,
  RISK_COLORS.unknown,
];
const RASTER_FALLBACK: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
    },
  },
  layers: [
    { id: 'paper', type: 'background', paint: { 'background-color': '#e6eae5' } },
    { id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -0.82, 'raster-contrast': -0.17 } },
  ],
};

const LINE_LAYOUT = { 'line-cap': 'round', 'line-join': 'round' } as const;
const CHECKPOINT_LAYERS = ['checkpoint-selected-dot', 'checkpoint-other-dot'];
const ROUTE_LAYERS = ['route-selected-hit', 'route-other-hit'];
const FORECAST_SOURCE = 'corridor-forecast';
const FORECAST_RASTER = 'corridor-heatmap';

function addLayers(map: MapView) {
  for (const id of ['route-lines', 'route-checkpoints']) {
    map.addSource(id, { type: 'geojson', data: EMPTY });
  }

  for (const selected of [false, true]) {
    const id = selected ? 'route-selected' : 'route-other';
    map.addLayer({
      id: `${id}-hit`, type: 'line', source: 'route-lines', layout: LINE_LAYOUT,
      paint: { 'line-width': selected ? 19 : 14, 'line-opacity': 0 },
    });
    map.addLayer({
      id: `${id}-case`, type: 'line', source: 'route-lines', layout: LINE_LAYOUT,
      paint: { 'line-color': '#ffffff', 'line-width': selected ? 8.5 : 5.5, 'line-opacity': selected ? 0.97 : 0.9 },
    });
    map.addLayer({
      id: `${id}-risk`, type: 'line', source: 'route-lines', layout: LINE_LAYOUT,
      paint: {
        'line-color': RISK_COLOR,
        'line-width': selected ? 5.1 : 3.1,
        'line-opacity': selected ? 1 : 0.8,
        ...(selected ? {} : { 'line-dasharray': [2, 1.25] }),
      },
    });
  }

  map.addLayer({
    id: 'route-focus-case', type: 'line', source: 'route-lines', layout: LINE_LAYOUT,
    filter: ['==', ['get', 'segmentIndex'], -1],
    paint: { 'line-color': '#233b35', 'line-width': 13, 'line-opacity': 0.9 },
  }, 'route-selected-case');

  for (const selected of [false, true]) {
    map.addLayer({
      id: selected ? 'checkpoint-selected-dot' : 'checkpoint-other-dot',
      type: 'circle', source: 'route-checkpoints',
      paint: {
        'circle-color': selected ? '#ffffff' : RISK_COLOR,
        'circle-radius': selected ? 4.4 : 3.15,
        'circle-stroke-color': selected ? RISK_COLOR : '#ffffff',
        'circle-stroke-width': selected ? 2.1 : 1.2,
        'circle-opacity': selected ? 1 : 0.82,
        'circle-stroke-opacity': selected ? 1 : 0.82,
      },
    });
  }

  map.addLayer({
    id: 'checkpoint-focus', type: 'circle', source: 'route-checkpoints',
    filter: ['==', ['get', 'checkpointId'], ''],
    paint: {
      'circle-radius': 9, 'circle-color': RISK_COLOR, 'circle-stroke-width': 2.5,
      'circle-stroke-color': '#ffffff',
    },
  });
  map.addLayer({
    id: 'checkpoint-focus-center', type: 'circle', source: 'route-checkpoints',
    filter: ['==', ['get', 'checkpointId'], ''],
    paint: { 'circle-radius': 3, 'circle-color': '#ffffff' },
  });
}

function nearLongitude([longitude, latitude]: Coordinate, reference: number): Coordinate {
  return [longitude + 360 * Math.round((reference - longitude) / 360), latitude];
}

function setRouteData(map: MapView, plan: Plan | null) {
  const lines: Feature<LineString>[] = [];
  const checkpoints: Feature<Point>[] = [];
  for (const route of plan?.routes ?? []) {
    const reference = plan?.origin.lon ?? INITIAL_CENTER[0];
    const segments = route.segments.length ? route.segments : [{ risk: 'unknown', geometry: route.geometry }];
    for (const [segmentIndex, segment] of segments.entries()) {
      if (segment.geometry.length < 2) continue;
      lines.push({
        type: 'Feature', properties: { routeId: route.id, risk: segment.risk, segmentIndex },
        geometry: { type: 'LineString', coordinates: segment.geometry.map((point) => nearLongitude(point, reference)) },
      });
    }
    for (const checkpoint of route.checkpoints) {
      checkpoints.push({
        type: 'Feature',
        properties: { routeId: route.id, checkpointId: checkpoint.id, risk: checkpoint.risk },
        geometry: { type: 'Point', coordinates: nearLongitude([checkpoint.lon, checkpoint.lat], reference) },
      });
    }
  }
  map.getSource<GeoJSONSource>('route-lines')?.setData({ type: 'FeatureCollection', features: lines });
  map.getSource<GeoJSONSource>('route-checkpoints')?.setData({ type: 'FeatureCollection', features: checkpoints });
}

function fitTrip(map: MapView, plan: Plan | null, duration = 0) {
  const bounds = new maplibre.LngLatBounds();
  const reference = plan?.origin.lon ?? INITIAL_CENTER[0];
  for (const route of plan?.routes ?? []) {
    for (const coordinate of route.geometry) bounds.extend(nearLongitude(coordinate, reference));
  }
  if (bounds.isEmpty()) {
    map.easeTo({ center: INITIAL_CENTER, zoom: 3.2, duration });
    return;
  }
  const compact = map.getContainer().clientWidth < 500;
  map.fitBounds(bounds, {
    padding: compact ? { left: 47, right: 47, top: 52, bottom: 63 } : { left: 72, right: 73, top: 64, bottom: 73 },
    maxZoom: 12, duration,
  });
}

function endpointMarker(name: string, kind: 'Start' | 'Finish', coordinates: [number, number]) {
  const marker = document.createElement('div');
  marker.className = `route-map__endpoint route-map__endpoint--${kind.toLowerCase()}`;
  marker.setAttribute('role', 'img');
  marker.setAttribute('aria-label', `${kind}: ${name}`);
  const dot = document.createElement('span');
  dot.className = 'route-map__endpoint-icon';
  dot.textContent = kind === 'Start' ? 'O' : 'D';
  const label = document.createElement('span');
  label.className = 'route-map__endpoint-label';
  label.textContent = name.split(',').slice(0, 2).join(',');
  marker.append(dot, label);
  return new maplibre.Marker({ element: marker }).setLngLat(coordinates);
}

function checkpointContent(checkpoint: Checkpoint, timezone: string | undefined) {
  const content = document.createElement('section');
  content.className = 'route-map__checkpoint';
  const heading = document.createElement('strong');
  heading.textContent = checkpoint.label || `Mile ${checkpoint.distanceMi.toLocaleString('en-US', { maximumFractionDigits: 1 })}`;
  const severity = document.createElement('span');
  severity.className = 'route-map__checkpoint-risk';
  severity.style.color = RISK_COLORS[checkpoint.risk];
  severity.textContent = RISK_LABELS[checkpoint.risk];
  const eta = document.createElement('p');
  eta.textContent = `ETA ${formatTime(checkpoint.eta, timezone, true)}`;
  const reason = document.createElement('p');
  reason.className = 'route-map__checkpoint-reason';
  reason.textContent = checkpoint.reason;
  content.append(heading, severity, eta, reason);
  return content;
}

function clearance([x, y]: Coordinate, lines: Coordinate[][]) {
  let nearest = Infinity;
  const xScale = Math.cos(y * Math.PI / 180);
  for (const line of lines) {
    for (let index = 1; index < line.length; index += 1) {
      const [startX, startY] = line[index - 1];
      const [endX, endY] = line[index];
      const ax = (startX - x) * xScale;
      const ay = startY - y;
      const dx = (endX - startX) * xScale;
      const dy = endY - startY;
      const squaredLength = dx * dx + dy * dy;
      const fraction = squaredLength ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / squaredLength)) : 0;
      nearest = Math.min(nearest, (ax + fraction * dx) ** 2 + (ay + fraction * dy) ** 2);
    }
  }
  return nearest;
}

function routeMarkerPosition(route: Route, index: number, geometries: Coordinate[][], reference: number) {
  const line = geometries[index];
  if (line.length < 2) return null;
  const portion = 0.43 + Math.min(index, 2) * 0.07;
  const along = (line.length - 1) * portion;
  const [a, b] = [line[Math.floor(along)], line[Math.ceil(along)]];
  const fraction = along - Math.floor(along);
  let best: Coordinate = [a[0] + fraction * (b[0] - a[0]), a[1] + fraction * (b[1] - a[1])];
  const others = geometries.filter((_, i) => i !== index);
  let bestClearance = clearance(best, others);
  for (const mileFraction of [0.24, 0.36, 0.5, 0.64, 0.76]) {
    const nearest = route.checkpoints.reduce<Checkpoint | undefined>((previous, point) => !previous
      || Math.abs(point.distanceMi / route.distanceMi - mileFraction) < Math.abs(previous.distanceMi / route.distanceMi - mileFraction)
      ? point : previous, undefined);
    if (!nearest || nearest.distanceMi === 0 || nearest.distanceMi >= route.distanceMi) continue;
    const point = nearLongitude([nearest.lon, nearest.lat], reference);
    const distance = clearance(point, others);
    if (distance > bestClearance) {
      bestClearance = distance;
      best = point;
    }
  }
  return best;
}

function riskCheckpoint(map: MapView, plan: Plan | null, routeId: string, segmentIndex: number, point: PixelPoint) {
  const route = plan?.routes.find((item) => item.id === routeId);
  const segment = route?.segments[segmentIndex];
  if (!segment || segment.risk === 'low' || segment.risk === 'moderate') return;
  const ids = new Set(segment.checkpointIds);
  let closest: Checkpoint | undefined;
  let distance = Infinity;
  for (const checkpoint of route?.checkpoints ?? []) {
    if (!ids.has(checkpoint.id)) continue;
    const coordinate = nearLongitude([checkpoint.lon, checkpoint.lat], map.getCenter().lng);
    const pixels = map.project(coordinate).distSqr(point);
    if (pixels < distance) {
      distance = pixels;
      closest = checkpoint;
    }
  }
  return closest;
}

export default function RouteMap({
  plan, selectedRouteId, selectedCheckpointId, forecastHour, forecastLayer, showHeatmap,
  onSelectRoute, onSelectCheckpoint, onClearCheckpoint,
}: RouteMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ plan, selectedRouteId, onSelectRoute, onSelectCheckpoint });
  const fittedTrip = useRef<string | undefined>(undefined);
  const routeMarkers = useRef<Map<string, HTMLButtonElement>>(new Map());
  const raster = useRef<{ signature: string; texture: NonNullable<ReturnType<typeof createForecastTexture>> } | null>(null);
  const [map, setMap] = useState<MapView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const forecast = plan?.forecast;
  const grid = forecast?.grid;
  const rasterSignature = useMemo(() => grid && [grid.columns, grid.rows, ...grid.bounds, ...grid.active].join(','), [grid]);
  const selectedCheckpoint = useMemo(
    () => plan?.routes.find((route) => route.id === selectedRouteId)?.checkpoints.find((checkpoint) => checkpoint.id === selectedCheckpointId),
    [plan, selectedRouteId, selectedCheckpointId],
  );

  useEffect(() => {
    callbacks.current = { plan, selectedRouteId, onSelectRoute, onSelectCheckpoint };
  }, [plan, selectedRouteId, onSelectRoute, onSelectCheckpoint]);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const request = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), 5500);
    let disposed = false;
    let view: MapView | undefined;

    async function mountMap() {
      let style = RASTER_FALLBACK;
      try {
        const response = await fetch(BASEMAP, { signal: request.signal });
        if (response.ok) {
          const vectorStyle: StyleSpecification = await response.json();
          style = { ...vectorStyle, projection: { type: 'mercator' } };
        }
      } catch {
        // The route layers also work when vector tiles are unavailable.
      } finally {
        window.clearTimeout(timeout);
      }
      if (disposed || !element) return;

      try {
        view = new maplibre.Map({
          container: element, style, center: INITIAL_CENTER, zoom: 3.2,
          minZoom: 2, maxZoom: 16, dragRotate: false, pitchWithRotate: false,
          maxPitch: 0, scrollZoom: false,
          attributionControl: { compact: false },
        });
      } catch {
        setUnavailable(true);
        return;
      }

      const activeMap = view;
      activeMap.getCanvas().setAttribute('aria-label', 'Route weather map. Use the arrow keys to pan.');
      activeMap.touchZoomRotate.disableRotation();
      activeMap.once('style.load', () => {
        addLayers(activeMap);
        activeMap.on('click', (event) => {
          const selection = callbacks.current;
          const hitRadius = new maplibre.Point(6, 6);
          const area: [typeof event.point, typeof event.point] = [event.point.sub(hitRadius), event.point.add(hitRadius)];
          const hits = activeMap.queryRenderedFeatures(area, { layers: CHECKPOINT_LAYERS });
          const checkpoint = hits.find((hit) => hit.properties?.routeId === selection.selectedRouteId) ?? hits[0];
          if (checkpoint?.properties) {
            selection.onSelectCheckpoint(checkpoint.properties.routeId, checkpoint.properties.checkpointId);
            return;
          }
          const route = activeMap.queryRenderedFeatures(event.point, { layers: ROUTE_LAYERS })[0];
          if (!route?.properties) return;
          const { routeId, segmentIndex } = route.properties;
          const representative = routeId === selection.selectedRouteId
            ? riskCheckpoint(activeMap, selection.plan, routeId, segmentIndex, event.point)
            : undefined;
          if (representative) selection.onSelectCheckpoint(routeId, representative.id);
          else selection.onSelectRoute(routeId);
        });
        activeMap.on('mousemove', (event) => {
          const hasFeature = activeMap.queryRenderedFeatures(event.point, { layers: [...CHECKPOINT_LAYERS, ...ROUTE_LAYERS] }).length > 0;
          activeMap.getCanvas().style.cursor = hasFeature ? 'pointer' : '';
        });
        setMap(activeMap);
      });
    }

    void mountMap();
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      request.abort();
      view?.remove();
    };
  }, []);

  useEffect(() => {
    if (!map) return;
    setRouteData(map, plan);
    const tripKey = plan ? `${plan.origin.lon},${plan.origin.lat}|${plan.destination.lon},${plan.destination.lat}|${plan.forecast.grid.bounds.join(',')}` : '';
    if (fittedTrip.current !== tripKey) {
      fitTrip(map, plan);
      fittedTrip.current = tripKey;
    }
    if (!plan) return;
    const reference = plan.origin.lon;
    const geometry = plan.routes[0]?.geometry;
    const start = endpointMarker(plan.origin.label, 'Start', nearLongitude(geometry?.[0] ?? [plan.origin.lon, plan.origin.lat], reference)).addTo(map);
    const finish = endpointMarker(plan.destination.label, 'Finish', nearLongitude(geometry?.at(-1) ?? [plan.destination.lon, plan.destination.lat], reference)).addTo(map);
    const geometries = plan.routes.map((route) => route.geometry.map((point) => nearLongitude(point, reference)));
    const markers: maplibre.Marker[] = [];
    plan.routes.forEach((route, index) => {
      const position = routeMarkerPosition(route, index, geometries, reference);
      if (!position) return;
      const element = document.createElement('button');
      const letter = routeLetter(plan, route);
      element.type = 'button';
      element.className = 'route-map__route-label';
      element.textContent = letter;
      element.setAttribute('aria-label', `Select route ${letter}, ${route.name}`);
      element.title = `${letter} · ${route.name}`;
      element.addEventListener('click', (event) => {
        event.stopPropagation();
        callbacks.current.onSelectRoute(route.id);
      });
      routeMarkers.current.set(route.id, element);
      markers.push(new maplibre.Marker({ element, offset: [0, index % 2 ? 20 : -20] }).setLngLat(position).addTo(map));
    });
    return () => {
      start.remove();
      finish.remove();
      markers.forEach((marker) => marker.remove());
      routeMarkers.current.clear();
    };
  }, [map, plan]);

  useEffect(() => {
    if (!map) return;
    const routeId = selectedRouteId ?? '';
    const active: ExpressionSpecification = ['==', ['get', 'routeId'], routeId];
    const other: ExpressionSpecification = ['!=', ['get', 'routeId'], routeId];
    for (const suffix of ['hit', 'case', 'risk']) {
      map.setFilter(`route-selected-${suffix}`, active);
      map.setFilter(`route-other-${suffix}`, other);
    }
    const route = plan?.routes.find((item) => item.id === selectedRouteId);
    const focusedSegment = route?.segments.findIndex((segment) => segment.risk !== 'low' && segment.risk !== 'moderate'
      && selectedCheckpointId !== null && segment.checkpointIds.includes(selectedCheckpointId)) ?? -1;
    map.setFilter('route-focus-case', ['all', active, ['==', ['get', 'segmentIndex'], focusedSegment]]);
    map.setFilter('checkpoint-selected-dot', active);
    map.setFilter('checkpoint-other-dot', other);
    const focus: ExpressionSpecification = ['all', active, ['==', ['get', 'checkpointId'], selectedCheckpointId ?? '']];
    map.setFilter('checkpoint-focus', focus);
    map.setFilter('checkpoint-focus-center', focus);
    for (const [id, element] of routeMarkers.current) element.setAttribute('aria-pressed', String(id === routeId));
  }, [map, plan, selectedRouteId, selectedCheckpointId]);

  useEffect(() => {
    if (!map) return;
    if (!grid || !grid.active.length || !rasterSignature || !showHeatmap) {
      if (map.getLayer(FORECAST_RASTER)) map.setLayoutProperty(FORECAST_RASTER, 'visibility', 'none');
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (raster.current?.signature !== rasterSignature) {
        if (map.getLayer(FORECAST_RASTER)) map.removeLayer(FORECAST_RASTER);
        if (map.getSource(FORECAST_SOURCE)) map.removeSource(FORECAST_SOURCE);
        const texture = createForecastTexture(grid);
        raster.current = texture ? { signature: rasterSignature, texture } : null;
      }
      if (!raster.current) return;
      const { texture } = raster.current;
      texture.paint(forecast.frames.find((entry) => entry.hour === forecastHour)?.values ?? [], forecastLayer);
      const source = map.getSource<CanvasSource>(FORECAST_SOURCE);
      if (!source) {
        map.addSource(FORECAST_SOURCE, { type: 'canvas', canvas: texture.canvas, coordinates: texture.coordinates, animate: false });
        map.addLayer({
          id: FORECAST_RASTER, type: 'raster', source: FORECAST_SOURCE,
          paint: { 'raster-fade-duration': 0, 'raster-resampling': 'nearest' },
        }, map.getStyle().layers.find((layer) => layer.type === 'symbol')?.id ?? 'route-other-hit');
        return;
      }
      if (map.getLayoutProperty(FORECAST_RASTER, 'visibility') === 'none') map.setLayoutProperty(FORECAST_RASTER, 'visibility', 'visible');
      // Upload one updated texture without keeping the map's animation loop running.
      source.play();
      source.pause();
      map.triggerRepaint();
    });
    return () => cancelAnimationFrame(frame);
  }, [map, forecast, grid, rasterSignature, forecastHour, forecastLayer, showHeatmap]);

  useEffect(() => {
    if (!map || !selectedCheckpoint) return;
    const coordinates = nearLongitude([selectedCheckpoint.lon, selectedCheckpoint.lat], map.getCenter().lng);
    const point = map.project(coordinates);
    const canvas = map.getCanvas();
    if (point.x < 70 || point.x > canvas.clientWidth - 70 || point.y < 55 || point.y > canvas.clientHeight - 85) {
      map.easeTo({ center: coordinates, duration: 320 });
    }
    const popup = new maplibre.Popup({
      closeButton: false, closeOnClick: false, focusAfterOpen: false,
      className: 'route-map__popup', offset: 15, maxWidth: '235px',
    })
      .setLngLat(coordinates)
      .setDOMContent(checkpointContent(selectedCheckpoint, plan?.origin.timezone))
      .addTo(map);
    return () => { popup.remove(); };
  }, [map, plan?.origin.timezone, selectedCheckpoint]);

  return (
    <div className="route-map" aria-label="Interactive trip map" role="region" onKeyDown={(event) => {
      if (event.key === 'Escape' && selectedCheckpointId && onClearCheckpoint) {
        event.stopPropagation();
        onClearCheckpoint();
      }
    }}>
      <div className="route-map__canvas" ref={container} />
      {!map && (
        <div className="route-map__status" role="status">
          <MapPin size={19} aria-hidden="true" />
          <span>{unavailable ? 'Map unavailable on this device. Use the route comparison and ETA checkpoints.' : 'Loading map…'}</span>
        </div>
      )}
      {map && (
        <div className="route-map__controls" aria-label="Map controls" role="group">
          <div className="route-map__zoom">
            <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => map.zoomIn({ duration: 240 })}>
              <Plus size={18} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => map.zoomOut({ duration: 240 })}>
              <Minus size={18} aria-hidden="true" />
            </button>
          </div>
          <button type="button" aria-label="Fit route map" title="Fit route map" onClick={() => fitTrip(map, plan, 330)}>
            <Crosshair size={17} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
