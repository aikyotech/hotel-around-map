/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Address -> coordinates lookup.
 *
 * Primary: the free, key-less Japan address geocoder published by GSI (国土地理院). It is
 * strict about input, though: an address copied from a shop's website or Google Maps usually
 * carries a postal code ("〒790-0842"), full-width digits ("５−６"), "番地/号" wording or a
 * building name ("道後ビル1F"), and any of those makes GSI return nothing. That was the
 * "住所を入れても地図に反映されない" report. So we normalize the address first and, if that
 * still finds nothing, retry with progressively shorter forms (drop the building, then the
 * house number) so staff at least land on the right block and can fine-tune the pin.
 *
 * Fallback: OpenStreetMap Nominatim (also free and key-less) when GSI errors or finds
 * nothing. Staff-only, low-volume use fits Nominatim's usage policy (identifying UA, ≤1 req/s).
 */

const GSI_ENDPOINT = 'https://msearch.gsi.go.jp/address-search/AddressSearch';
const NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'hotel-around-map/1.0 (hotel concierge CMS address lookup)';

interface GsiResult {
  geometry: { coordinates: [number, number] };
  properties: { title: string };
}

interface NominatimResult {
  lat: string;
  lon: string;
  display_name: string;
}

export interface GeocodeResult {
  title: string;
  latitude: number;
  longitude: number;
  // How precisely the result matches what staff typed, so the CMS can warn when only the
  // town/block (not the exact house number) was found.
  precision: 'exact' | 'approximate';
}

const toHalfWidth = (s: string) =>
  s
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[‐－―−ー–—]/g, (ch, offset, str) => {
      // Only treat long-vowel marks (ー) as hyphens when they sit between digits, so katakana
      // place names (e.g. "センター") are left alone.
      if (ch !== 'ー') return '-';
      const prev = str[offset - 1];
      const next = str[offset + 1];
      return /[0-9０-９]/.test(prev ?? '') && /[0-9０-９]/.test(next ?? '') ? '-' : ch;
    })
    .replace(/　/g, ' ');

// "〒790-0842 愛媛県松山市道後湯之町５−６ 道後ビル1F" -> "愛媛県松山市道後湯之町5-6"
export function normalizeAddress(raw: string): string {
  let s = toHalfWidth(raw.trim());
  s = s.replace(/^(日本[、,]?\s*)/, '');
  s = s.replace(/〒?\s*\d{3}-?\d{4}\s*/g, ' '); // postal code
  // "5丁目6番地7号" / "5番6号" / "5番地の6" -> "5-6-7" style that GSI understands
  s = s.replace(/(\d+)丁目/g, '$1-').replace(/(\d+)番地?の?/g, '$1-').replace(/(\d+)号/g, '$1');
  s = s.replace(/-+/g, '-').replace(/-(?=\s|$)/g, '');
  // Drop anything after the house number (building name, floor, room).
  const m = s.match(/^(.*?\d+(?:-\d+)*)(?:\s|[^\d-]|$)/);
  if (m && /[都道府県市区町村郡]/.test(m[1])) s = m[1];
  return s.replace(/\s+/g, '').trim();
}

// Progressively shorter queries: full -> without the last number group -> town only.
export function addressCandidates(raw: string): string[] {
  const normalized = normalizeAddress(raw);
  const list = [normalized];
  let cur = normalized;
  while (/-\d+$/.test(cur)) {
    cur = cur.replace(/-\d+$/, '');
    list.push(cur);
  }
  const townOnly = cur.replace(/\d+$/, '');
  if (townOnly && townOnly !== cur) list.push(townOnly);
  const original = raw.trim();
  if (!list.includes(original)) list.push(original);
  return Array.from(new Set(list.filter((q) => q.length >= 2)));
}

async function searchGsi(query: string): Promise<GeocodeResult[]> {
  const res = await fetch(`${GSI_ENDPOINT}?q=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`GSI geocoding API returned status ${res.status}`);
  const data = (await res.json()) as GsiResult[];
  return (Array.isArray(data) ? data : []).slice(0, 5).map((item) => ({
    title: item.properties.title,
    longitude: item.geometry.coordinates[0],
    latitude: item.geometry.coordinates[1],
    precision: 'exact',
  }));
}

async function searchNominatim(query: string): Promise<GeocodeResult[]> {
  const url = `${NOMINATIM_ENDPOINT}?format=json&limit=5&countrycodes=jp&accept-language=ja&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Nominatim returned status ${res.status}`);
  const data = (await res.json()) as NominatimResult[];
  return (Array.isArray(data) ? data : []).map((item) => ({
    title: item.display_name,
    latitude: Number(item.lat),
    longitude: Number(item.lon),
    precision: 'exact',
  }));
}

export async function geocodeAddress(address: string): Promise<GeocodeResult[]> {
  const candidates = addressCandidates(address);
  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i++) {
    try {
      const results = await searchGsi(candidates[i]);
      if (results.length > 0) {
        return i === 0 ? results : results.map((r) => ({ ...r, precision: 'approximate' as const }));
      }
    } catch (e) {
      lastError = e;
      break; // GSI itself is unreachable; go straight to the fallback
    }
  }

  // Fallback: Nominatim with the normalized full address, then the shorter forms.
  for (let i = 0; i < Math.min(candidates.length, 2); i++) {
    try {
      const results = await searchNominatim(candidates[i]);
      if (results.length > 0) {
        return i === 0 ? results : results.map((r) => ({ ...r, precision: 'approximate' as const }));
      }
    } catch (e) {
      lastError = e;
    }
  }

  if (lastError) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  return [];
}

// ---- Google Maps URL -> coordinates ----

// Pulls coordinates out of the common Google Maps URL shapes:
//   .../place/.../@33.85,132.78,17z/...      (map viewport — used only as a last resort)
//   ...!3d33.8521!4d132.7865...              (the place pin itself — most accurate)
//   ...?q=33.85,132.78  /  ?ll=  /  ?query=  /  ?destination=
export function extractLatLngFromGoogleMapsUrl(url: string): { latitude: number; longitude: number } | null {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    // keep as-is
  }
  const valid = (lat: number, lng: number) =>
    Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

  const pin = decoded.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (pin && valid(+pin[1], +pin[2])) return { latitude: +pin[1], longitude: +pin[2] };

  const param = decoded.match(/[?&](?:q|ll|query|destination|center)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/);
  if (param && valid(+param[1], +param[2])) return { latitude: +param[1], longitude: +param[2] };

  const at = decoded.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at && valid(+at[1], +at[2])) return { latitude: +at[1], longitude: +at[2] };

  return null;
}

// For a Google Maps URL with no coordinates in it (e.g. "?q=道後温泉本館"), the place name /
// address in the query can still be geocoded.
export function extractQueryFromGoogleMapsUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const q = u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('destination');
    if (q && !/^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(q)) return q;
    const place = u.pathname.match(/\/maps\/place\/([^/]+)/);
    if (place) return decodeURIComponent(place[1].replace(/\+/g, ' '));
  } catch {
    // not a URL
  }
  return null;
}

const GOOGLE_MAPS_HOSTS = /^(?:www\.)?(?:google\.[a-z.]+|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl)$/i;

export function isGoogleMapsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && GOOGLE_MAPS_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

// Short links (maps.app.goo.gl/...) hide the coordinates behind redirects, so follow them
// (manually, and only while they stay on Google Maps hosts) to reach the full URL.
export async function resolveGoogleMapsUrl(url: string): Promise<string> {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (extractLatLngFromGoogleMapsUrl(current)) return current;
    const res = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    const location = res.headers.get('location');
    if (!location || res.status < 300 || res.status >= 400) return current;
    const next = new URL(location, current).toString();
    if (!isGoogleMapsUrl(next)) return current;
    current = next;
  }
  return current;
}
