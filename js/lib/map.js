// MapLibre helpers: map factory, GeoJSON sources, geofence layers, 3D
// buildings, smooth marker movement.

import { mapStyle, defaultCenter, defaultZoom } from '../config.js';
import { boundsOf } from './geo.js';

const OWN_3D_LAYER = 'trackit-3d-buildings';
const ready = new WeakMap();
const markerAnims = new WeakMap();

/** @returns {any} */
function gl() {
  const m = globalThis.maplibregl;
  if (!m) throw new Error('The map library did not load. Check the internet connection and reload.');
  return m;
}

/**
 * Colour from a CSS custom property with a fallback, so the CSS can theme
 * map paint (MapLibre paint cannot use CSS directly).
 */
export function cssColor(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}

/** Map paint colours (read once per call so theme changes apply on rebuild). */
export function mapColors() {
  return {
    pending: cssColor('--map-pending', '#f59e0b'),
    visited: cssColor('--map-visited', '#16a34a'),
    missed: cssColor('--map-missed', '#dc2626'),
    preview: cssColor('--map-preview', '#2563eb'),
    route: cssColor('--map-route', '#2563eb'),
    routeDone: cssColor('--map-route-done', '#1d4ed8'),
    buildings: cssColor('--map-buildings', '#d9d4cc'),
  };
}

/**
 * Creates a map. Safe to call while the container is hidden; call
 * map.resize() when it becomes visible.
 * @param {HTMLElement} container
 * @param {{center?: [number, number], zoom?: number, scale?: boolean}} [opts]
 * @returns {any}
 */
export function createMap(container, opts = {}) {
  const lib = gl();
  const map = new lib.Map({
    container,
    style: mapStyle,
    center: opts.center || defaultCenter,
    zoom: opts.zoom ?? defaultZoom,
    maxPitch: 70,
    attributionControl: { compact: true },
  });
  map.addControl(new lib.NavigationControl({ visualizePitch: true }), 'top-right');
  if (opts.scale) map.addControl(new lib.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.on('error', (e) => {
    // Tile or sprite failures should not break the page.
    console.warn('Map error:', e && e.error ? e.error.message : e);
  });
  ready.set(map, new Promise((resolve) => map.once('load', resolve)));
  return map;
}

/** Resolves when the map style has loaded. */
export function whenReady(map) {
  return ready.get(map) || Promise.resolve();
}

/** Adds or updates a GeoJSON source. */
export function setGeoJson(map, id, data) {
  const src = map.getSource(id);
  if (src) src.setData(data);
  else map.addSource(id, { type: 'geojson', data });
}

/** Empty FeatureCollection. */
export function emptyCollection() {
  return { type: 'FeatureCollection', features: [] };
}

/**
 * Id of the first layer in the style's final block of label layers, so our
 * layers sit above every road, bridge and building but under place names.
 * (The very first symbol layer is no good: in the Liberty style it is the
 * one-way arrows, which come before bridges and buildings.)
 */
export function firstSymbolLayerId(map) {
  const layers = map.getStyle()?.layers || [];
  let i = layers.length;
  while (i > 0 && layers[i - 1].type === 'symbol') i -= 1;
  return i < layers.length ? layers[i].id : undefined;
}

/** Shows or hides a layer. */
export function setLayerVisible(map, id, visible) {
  if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
}

/**
 * Fill + outline layers for geofence circles; features carry a "status"
 * property (pending | visited | missed | preview).
 * @param {any} map
 * @param {string} sourceId
 * @param {{opacity?: number}} [opts]
 * @returns {string[]} layer ids
 */
export function addGeofenceLayers(map, sourceId, opts = {}) {
  const c = mapColors();
  const color = ['match', ['get', 'status'],
    'visited', c.visited,
    'missed', c.missed,
    'preview', c.preview,
    c.pending];
  const before = firstSymbolLayerId(map);
  const fillId = `${sourceId}-fill`;
  const lineId = `${sourceId}-line`;
  if (!map.getSource(sourceId)) setGeoJson(map, sourceId, emptyCollection());
  if (!map.getLayer(fillId)) {
    map.addLayer({
      id: fillId,
      type: 'fill',
      source: sourceId,
      paint: { 'fill-color': color, 'fill-opacity': opts.opacity ?? 0.18 },
    }, before);
  }
  if (!map.getLayer(lineId)) {
    map.addLayer({
      id: lineId,
      type: 'line',
      source: sourceId,
      paint: { 'line-color': color, 'line-width': 2, 'line-opacity': 0.9 },
    }, before);
  }
  return [fillId, lineId];
}

/**
 * Switches between 2D (pitch 0) and 3D (pitch 60 with extruded buildings).
 * Uses the style's own fill-extrusion layer when there is one; otherwise adds
 * one from the openmaptiles "building" layer using render_height.
 */
export function set3D(map, on) {
  const apply = () => {
    const layers = map.getStyle()?.layers || [];
    const styleOwn = layers.find((l) => l.type === 'fill-extrusion' && l.id !== OWN_3D_LAYER);
    if (styleOwn) {
      setLayerVisible(map, styleOwn.id, true);
    } else if (on && !map.getLayer(OWN_3D_LAYER) && map.getSource('openmaptiles')) {
      map.addLayer({
        id: OWN_3D_LAYER,
        type: 'fill-extrusion',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 13,
        paint: {
          'fill-extrusion-color': mapColors().buildings,
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 0],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 0.85,
        },
      }, firstSymbolLayerId(map));
    }
    setLayerVisible(map, OWN_3D_LAYER, on);
    const view = { pitch: on ? 60 : 0, bearing: on ? (map.getBearing() || -17.6) : 0 };
    tilt.set(map, view);
    map.easeTo({ ...view, duration: 800 });
  };
  whenReady(map).then(apply);
}

/** Pitch/bearing chosen with the 2D/3D toggle, remembered per map. */
const tilt = new WeakMap();

/**
 * The pitch and bearing the map should have. Camera moves that follow a
 * marker pass this along, otherwise they cut the 3D tilt animation short and
 * leave the map flat.
 */
export function tiltOf(map) {
  return tilt.get(map) || { pitch: map.getPitch(), bearing: map.getBearing() };
}

/**
 * Fits the camera to [lng, lat] positions.
 * @param {any} map
 * @param {Array<[number, number]>} positions
 * @param {{maxZoom?: number, padding?: number, animate?: boolean}} [opts]
 */
export function fitTo(map, positions, opts = {}) {
  const b = boundsOf(positions);
  if (!b) return false;
  const maxZoom = opts.maxZoom ?? 15;
  const same = b[0][0] === b[1][0] && b[0][1] === b[1][1];
  if (same) {
    map.easeTo({ center: b[0], zoom: Math.min(maxZoom, 15), duration: opts.animate === false ? 0 : 800 });
  } else {
    map.fitBounds(b, { padding: opts.padding ?? 60, maxZoom, duration: opts.animate === false ? 0 : 800 });
  }
  return true;
}

/**
 * Creates a marker from a DOM element (cloned from a marker template).
 * @param {HTMLElement} element
 * @param {[number, number]} lngLat
 * @param {{draggable?: boolean}} [opts]
 * @returns {any}
 */
export function makeMarker(element, lngLat, opts = {}) {
  const lib = gl();
  return new lib.Marker({ element, draggable: Boolean(opts.draggable), anchor: 'center' }).setLngLat(lngLat);
}

/** Popup holding a DOM node. */
export function makePopup(content) {
  const lib = gl();
  return new lib.Popup({ offset: 18, closeButton: true, maxWidth: '300px', focusAfterOpen: false }).setDOMContent(content);
}

/**
 * Moves a marker smoothly to a new position.
 * @param {any} marker
 * @param {[number, number]} to [lng, lat]
 * @param {number} [duration]
 */
export function animateMarker(marker, to, duration = 1000) {
  cancelMarkerAnimation(marker);
  const fromLL = marker.getLngLat();
  const from = [fromLL.lng, fromLL.lat];
  if (Math.abs(from[0] - to[0]) < 1e-9 && Math.abs(from[1] - to[1]) < 1e-9) return;
  // Very long jumps (first fix after a gap) are not animated across the map.
  if (Math.abs(from[0] - to[0]) > 0.5 || Math.abs(from[1] - to[1]) > 0.5) {
    marker.setLngLat(to);
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const e = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    marker.setLngLat([from[0] + (to[0] - from[0]) * e, from[1] + (to[1] - from[1]) * e]);
    if (t < 1) markerAnims.set(marker, requestAnimationFrame(step));
    else markerAnims.delete(marker);
  };
  markerAnims.set(marker, requestAnimationFrame(step));
}

/** Stops a running marker animation. */
export function cancelMarkerAnimation(marker) {
  const id = markerAnims.get(marker);
  if (id) cancelAnimationFrame(id);
  markerAnims.delete(marker);
}
