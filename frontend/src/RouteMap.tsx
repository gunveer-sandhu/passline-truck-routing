import { Crosshair, MapPin, Minus, Plus } from 'lucide-react';
import maplibre, {
  type ExpressionSpecification,
  type GeoJSONSource,
  type Map as MapView,
  type StyleSpecification,
} from 'maplibre-gl';
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatTime, RISK_LABELS } from './planner';
import type { Checkpoint, Plan, Risk } from './types';
import 'maplibre-gl/dist/maplibre-gl.css';
import './route-map.css';

type RouteMapProps = {
  plan: Plan | null;
  selectedRouteId: string | null;
  selectedCheckpointId: string | null;
  forecastHour: number;
  showHeatmap: boolean;
  onSelectRoute: (id: string) => void;
  onSelectCheckpoint: (routeId: string, id: string) => void;
};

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

function addLayers(map: MapView) {
  for (const id of ['route-lines', 'route-checkpoints', 'corridor-forecast']) {
    map.addSource(id, { type: 'geojson', data: EMPTY });
  }

  map.addLayer({
    id: 'corridor-heatmap', type: 'heatmap', source: 'corridor-forecast',
    layout: { visibility: 'none' },
    paint: {
      'heatmap-weight': ['interpolate', ['linear'], ['get', 'weight'], 0, 0, 0.3, 0.1, 1, 1],
      'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 3, 0.82, 7, 1.1, 12, 1.35],
      'heatmap-radius': ['interpolate', ['exponential', 1.35], ['zoom'], 3, 23, 6, 48, 8, 70, 12, 110],
      'heatmap-opacity': 0.72,
      'heatmap-color': [
        'interpolate', ['linear'], ['heatmap-density'],
        0, 'rgba(164, 209, 244, 0)', 0.14, 'rgba(164, 209, 244, 0.45)',
        0.33, '#a4d1f4', 0.55, '#799dea', 0.77, '#7371d7', 1, '#633084',
      ],
    },
  }, map.getStyle().layers.find((layer) => layer.type === 'symbol')?.id);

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

function setRouteData(map: MapView, plan: Plan | null) {
  const lines: Feature<LineString>[] = [];
  const checkpoints: Feature<Point>[] = [];
  for (const route of plan?.routes ?? []) {
    const segments = route.segments.length ? route.segments : [{ risk: 'unknown', geometry: route.geometry }];
    for (const segment of segments) {
      if (segment.geometry.length < 2) continue;
      lines.push({
        type: 'Feature', properties: { routeId: route.id, risk: segment.risk },
        geometry: { type: 'LineString', coordinates: segment.geometry },
      });
    }
    for (const checkpoint of route.checkpoints) {
      checkpoints.push({
        type: 'Feature',
        properties: { routeId: route.id, checkpointId: checkpoint.id, risk: checkpoint.risk },
        geometry: { type: 'Point', coordinates: [checkpoint.lon, checkpoint.lat] },
      });
    }
  }
  map.getSource<GeoJSONSource>('route-lines')?.setData({ type: 'FeatureCollection', features: lines });
  map.getSource<GeoJSONSource>('route-checkpoints')?.setData({ type: 'FeatureCollection', features: checkpoints });
}

function fitTrip(map: MapView, plan: Plan | null, duration = 0) {
  const bounds = new maplibre.LngLatBounds();
  for (const route of plan?.routes ?? []) {
    for (const coordinate of route.geometry) bounds.extend(coordinate);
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
  dot.textContent = kind === 'Start' ? 'A' : 'B';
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

function forecastPoints(plan: Plan | null, hour: number): FeatureCollection<Point> {
  const current = plan?.forecast.frames.find((frame) => frame.hour === Math.floor(hour));
  const next = plan?.forecast.frames.find((frame) => frame.hour === Math.ceil(hour));
  const fraction = hour - Math.floor(hour);
  const nextWeights = fraction && next ? new Map(next.points.map(([lon, lat, weight]) => [`${lon},${lat}`, weight])) : null;
  const features = (current?.points ?? []).flatMap(([lon, lat, weight]): Feature<Point>[] => {
    const nextWeight = nextWeights?.get(`${lon},${lat}`);
    if (fraction && nextWeight === undefined) return [];
    const intensity = nextWeight === undefined ? weight : weight + (nextWeight - weight) * fraction;
    if (intensity <= 0) return [];
    return [{
      type: 'Feature', properties: { weight: intensity },
      geometry: { type: 'Point', coordinates: [lon, lat] },
    }];
  });
  return { type: 'FeatureCollection', features };
}

export default function RouteMap({
  plan, selectedRouteId, selectedCheckpointId, forecastHour, showHeatmap, onSelectRoute, onSelectCheckpoint,
}: RouteMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onSelectRoute, onSelectCheckpoint });
  const [map, setMap] = useState<MapView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const selectedCheckpoint = useMemo(
    () => plan?.routes.find((route) => route.id === selectedRouteId)?.checkpoints.find((checkpoint) => checkpoint.id === selectedCheckpointId),
    [plan, selectedRouteId, selectedCheckpointId],
  );

  useEffect(() => {
    callbacks.current = { onSelectRoute, onSelectCheckpoint };
  }, [onSelectRoute, onSelectCheckpoint]);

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
          renderWorldCopies: false, maxPitch: 0, scrollZoom: false,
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
          const hitRadius = new maplibre.Point(6, 6);
          const area: [typeof event.point, typeof event.point] = [event.point.sub(hitRadius), event.point.add(hitRadius)];
          const checkpoint = activeMap.queryRenderedFeatures(area, { layers: CHECKPOINT_LAYERS })[0];
          if (checkpoint?.properties) {
            callbacks.current.onSelectCheckpoint(checkpoint.properties.routeId, checkpoint.properties.checkpointId);
            return;
          }
          const route = activeMap.queryRenderedFeatures(event.point, { layers: ROUTE_LAYERS })[0];
          if (route?.properties) callbacks.current.onSelectRoute(route.properties.routeId);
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
    fitTrip(map, plan);
    if (!plan) return;
    const geometry = plan.routes[0]?.geometry;
    const start = endpointMarker(plan.origin.label, 'Start', geometry?.[0] ?? [plan.origin.lon, plan.origin.lat]).addTo(map);
    const finish = endpointMarker(plan.destination.label, 'Finish', geometry?.at(-1) ?? [plan.destination.lon, plan.destination.lat]).addTo(map);
    return () => {
      start.remove();
      finish.remove();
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
    map.setFilter('checkpoint-selected-dot', active);
    map.setFilter('checkpoint-other-dot', other);
    const focus: ExpressionSpecification = ['all', active, ['==', ['get', 'checkpointId'], selectedCheckpointId ?? '']];
    map.setFilter('checkpoint-focus', focus);
    map.setFilter('checkpoint-focus-center', focus);
  }, [map, selectedRouteId, selectedCheckpointId]);

  useEffect(() => {
    if (!map) return;
    map.setLayoutProperty('corridor-heatmap', 'visibility', showHeatmap ? 'visible' : 'none');
    if (!showHeatmap) return;
    // Coalesce rapid slider changes and leave routes and the camera undisturbed.
    const frame = requestAnimationFrame(() => {
      map.getSource<GeoJSONSource>('corridor-forecast')?.setData(forecastPoints(plan, forecastHour));
    });
    return () => cancelAnimationFrame(frame);
  }, [map, plan, forecastHour, showHeatmap]);

  useEffect(() => {
    if (!map || !selectedCheckpoint) return;
    const coordinates: [number, number] = [selectedCheckpoint.lon, selectedCheckpoint.lat];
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
    <div className="route-map" aria-label="Interactive trip map" role="region">
      <div className="route-map__canvas" ref={container} />
      {!map && (
        <div className="route-map__status" role="status">
          <MapPin size={19} aria-hidden="true" />
          <span>{unavailable ? 'Map unavailable on this device. Route details are available below.' : 'Loading map…'}</span>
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
