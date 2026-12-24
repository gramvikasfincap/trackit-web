// Place search combobox. Google Places when a key is configured, otherwise
// OpenStreetMap Nominatim (debounced 500 ms, never more than 1 request/s).

import { googleMapsApiKey } from '../config.js';
import { clone, fill } from './dom.js';
import { errorMessage } from './errors.js';

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=in&limit=6&q=';

/**
 * @typedef {{name: string, detail: string, lat?: number, lng?: number, ref?: any}} PlaceResult
 * @typedef {{debounceMs: number, credit: string,
 *   search: (q: string) => Promise<PlaceResult[]>,
 *   resolve: (r: PlaceResult) => Promise<{name: string, detail: string, lat: number, lng: number}>}} Provider
 */

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }
  });
}

/** @returns {Provider} */
function nominatimProvider() {
  let lastRequestAt = 0;
  /** @type {AbortController|null} */
  let controller = null;
  const cache = new Map();
  return {
    debounceMs: 500,
    credit: 'Search by OpenStreetMap.',
    async search(q) {
      const key = q.toLowerCase();
      if (cache.has(key)) return cache.get(key);
      if (controller) controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      const wait = lastRequestAt + 1000 - Date.now();
      if (wait > 0) await sleep(wait, signal);
      lastRequestAt = Date.now();
      const res = await fetch(NOMINATIM_URL + encodeURIComponent(q), {
        signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(res.status === 429 ? 'Too many searches. Wait a moment and try again.' : `Search service error (${res.status}).`);
      }
      const json = await res.json();
      const out = (Array.isArray(json) ? json : []).map((r) => {
        const display = String(r.display_name || '');
        const parts = display.split(',').map((s) => s.trim()).filter(Boolean);
        const name = r.name || parts[0] || display;
        const rest = parts[0] === name ? parts.slice(1) : parts;
        return { name, detail: rest.join(', '), lat: Number(r.lat), lng: Number(r.lon) };
      }).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng));
      cache.set(key, out);
      return out;
    },
    async resolve(r) {
      return { name: r.name, detail: r.detail, lat: /** @type {number} */ (r.lat), lng: /** @type {number} */ (r.lng) };
    },
  };
}

let googlePromise = null;

function loadGoogleMaps() {
  const g = /** @type {any} */ (globalThis).google;
  if (g && g.maps && g.maps.importLibrary) return Promise.resolve();
  if (!googlePromise) {
    googlePromise = new Promise((resolve, reject) => {
      const cb = '__trackitGoogleMapsReady';
      /** @type {any} */ (window)[cb] = () => {
        delete (/** @type {any} */ (window))[cb];
        resolve();
      };
      const s = document.createElement('script');
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(googleMapsApiKey)}`
        + `&v=weekly&loading=async&libraries=places&callback=${cb}`;
      s.async = true;
      s.onerror = () => {
        googlePromise = null;
        reject(new Error('Google Maps could not be loaded.'));
      };
      document.head.append(s);
    });
  }
  return googlePromise;
}

/** @returns {Provider} */
function googleProvider() {
  let token = null;
  let places = null;
  const getPlaces = async () => {
    if (!places) {
      await loadGoogleMaps();
      places = await /** @type {any} */ (globalThis).google.maps.importLibrary('places');
    }
    return places;
  };
  return {
    debounceMs: 250,
    credit: 'Search by Google.',
    async search(q) {
      const lib = await getPlaces();
      if (lib.AutocompleteSuggestion) {
        if (!token) token = new lib.AutocompleteSessionToken();
        const { suggestions } = await lib.AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input: q, sessionToken: token, includedRegionCodes: ['in'],
        });
        return (suggestions || []).filter((s) => s.placePrediction).slice(0, 6).map((s) => {
          const p = s.placePrediction;
          return {
            name: (p.mainText && p.mainText.text) || (p.text && p.text.text) || '',
            detail: (p.secondaryText && p.secondaryText.text) || '',
            ref: { kind: 'new', prediction: p },
          };
        });
      }
      // Older Places API
      const svc = new lib.AutocompleteService();
      if (!token) token = new lib.AutocompleteSessionToken();
      const res = await svc.getPlacePredictions({ input: q, sessionToken: token, componentRestrictions: { country: 'in' } });
      return ((res && res.predictions) || []).slice(0, 6).map((p) => ({
        name: p.structured_formatting ? p.structured_formatting.main_text : p.description,
        detail: p.structured_formatting ? p.structured_formatting.secondary_text || '' : '',
        ref: { kind: 'legacy', placeId: p.place_id },
      }));
    },
    async resolve(r) {
      const lib = await getPlaces();
      const sessionToken = token;
      token = null;
      if (r.ref.kind === 'new') {
        const place = r.ref.prediction.toPlace();
        await place.fetchFields({ fields: ['location', 'displayName', 'formattedAddress'] });
        return {
          name: place.displayName || r.name,
          detail: place.formattedAddress || r.detail,
          lat: place.location.lat(),
          lng: place.location.lng(),
        };
      }
      const svc = new lib.PlacesService(document.createElement('div'));
      const place = await new Promise((resolve, reject) => {
        svc.getDetails({ placeId: r.ref.placeId, fields: ['geometry', 'name', 'formatted_address'], sessionToken },
          (result, status) => (status === 'OK' && result ? resolve(result) : reject(new Error(`Google Places: ${status}`))));
      });
      return {
        name: place.name || r.name,
        detail: place.formatted_address || r.detail,
        lat: place.geometry.location.lat(),
        lng: place.geometry.location.lng(),
      };
    },
  };
}

/**
 * Wires a keyboard-navigable combobox.
 * @param {{input: HTMLInputElement, list: HTMLElement, status: HTMLElement,
 *   onPick: (place: {name: string, detail: string, lat: number, lng: number}) => void}} opts
 */
export function createPlaceSearch({ input, list, status, onPick }) {
  /** @type {Provider} */
  let provider = googleMapsApiKey ? googleProvider() : nominatimProvider();
  let usingGoogle = Boolean(googleMapsApiKey);
  /** @type {PlaceResult[]} */
  let results = [];
  let active = -1;
  let seq = 0;
  let timer = 0;
  const items = new WeakMap();

  const setStatus = (text) => { status.textContent = text || ''; };

  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  }

  function setActive(i) {
    const options = [...list.querySelectorAll('[role="option"]')];
    if (!options.length) return;
    active = (i + options.length) % options.length;
    options.forEach((el, idx) => {
      const on = idx === active;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const el = options[active];
    input.setAttribute('aria-activedescendant', el.id);
    el.scrollIntoView({ block: 'nearest' });
  }

  function render() {
    const nodes = [];
    if (!results.length) {
      nodes.push(clone('tpl-place-result-empty'));
    } else {
      results.forEach((r, i) => {
        const li = clone('tpl-place-result');
        li.id = `place-opt-${i}`;
        li.setAttribute('aria-selected', 'false');
        fill(li, { name: { text: r.name }, detail: { text: r.detail } });
        items.set(li, i);
        nodes.push(li);
      });
    }
    list.replaceChildren(...nodes);
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
  }

  async function run(q) {
    const my = ++seq;
    setStatus('Searching...');
    input.setAttribute('aria-busy', 'true');
    try {
      let r;
      try {
        r = await provider.search(q);
      } catch (err) {
        if (usingGoogle && err && err.name !== 'AbortError') {
          // Google failed (bad key, quota, blocked): fall back to OpenStreetMap.
          usingGoogle = false;
          provider = nominatimProvider();
          r = await provider.search(q);
        } else {
          throw err;
        }
      }
      if (my !== seq) return;
      results = r;
      render();
      setStatus(r.length ? `${r.length} ${r.length === 1 ? 'place' : 'places'} found. ${provider.credit}` : 'No places found.');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (my === seq) {
        close();
        setStatus(`Search failed: ${errorMessage(err)}`);
      }
    } finally {
      if (my === seq) input.removeAttribute('aria-busy');
    }
  }

  async function pick(i) {
    const r = results[i];
    if (!r) return;
    close();
    input.value = r.name;
    setStatus('Getting the location...');
    try {
      const place = await provider.resolve(r);
      onPick(place);
      setStatus(`Selected: ${place.name}${place.detail ? `, ${place.detail}` : ''}`);
    } catch (err) {
      setStatus(`Could not get that place: ${errorMessage(err)}`);
    }
  }

  const onInput = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) {
      seq += 1;
      close();
      setStatus(q ? 'Type at least 3 letters.' : '');
      return;
    }
    timer = setTimeout(() => run(q), provider.debounceMs);
  };

  const onKey = (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (list.hidden && results.length) render();
      setActive(active + 1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (list.hidden && results.length) render();
      setActive(active - 1);
    } else if (ev.key === 'Enter') {
      if (!list.hidden && active >= 0) {
        ev.preventDefault();
        pick(active);
      } else if (!list.hidden) {
        ev.preventDefault();
      }
    } else if (ev.key === 'Escape') {
      if (!list.hidden) {
        ev.preventDefault();
        close();
      }
    }
  };

  const onListMouseDown = (ev) => ev.preventDefault();
  const onListClick = (ev) => {
    const li = ev.target.closest('[role="option"]');
    if (li && items.has(li)) pick(items.get(li));
  };
  const onBlur = () => setTimeout(close, 150);

  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKey);
  input.addEventListener('blur', onBlur);
  list.addEventListener('mousedown', onListMouseDown);
  list.addEventListener('click', onListClick);

  return {
    clear() {
      seq += 1;
      clearTimeout(timer);
      input.value = '';
      results = [];
      close();
      setStatus('');
    },
    destroy() {
      clearTimeout(timer);
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('blur', onBlur);
      list.removeEventListener('mousedown', onListMouseDown);
      list.removeEventListener('click', onListClick);
    },
  };
}
