// TRACKIT website configuration.
// Fill in the Supabase project URL and the publishable (anon) key. Both are
// safe to ship to the browser: every table is protected by row level security.

/** Supabase project URL, e.g. https://abcd1234.supabase.co */
export const supabaseUrl = 'https://pquggilehfglmcbbyjfx.supabase.co';

/** Supabase publishable key (sb_publishable_... or the legacy anon key). */
export const supabaseKey = 'sb_publishable_z_SvYSgdlZKBgz7itbodAg_ZfSGzV5X';

/**
 * Optional Google Maps JavaScript API key (Places library). When empty, place
 * search uses OpenStreetMap Nominatim instead, which needs no key.
 */
export const googleMapsApiKey = '';

/** MapLibre style. OpenFreeMap is free, needs no key and has building heights. */
export const mapStyle = 'https://tiles.openfreemap.org/styles/liberty';

/** Map centre used before any data is loaded: [lng, lat] (centre of India). */
export const defaultCenter = [78.9629, 20.5937];

/** Zoom used before any data is loaded. */
export const defaultZoom = 4.3;
