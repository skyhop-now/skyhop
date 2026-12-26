import { autocomplete, photoSources, useGeoapify } from "./geoapify"
import type { Suggestion } from "./google-search"
import { getSearchBias, type MapView } from "./map-view"
import type { Candidate } from "./types"
import { dateLocale, getLang, locale, msg, searchLanguage, t } from "./i18n"

/**
 * Pull coordinates out of things people paste: "48.8584, 2.2945",
 * Google Maps URLs (…/@48.85,2.29,15z, …!3d48.85!4d2.29, ?q=48.85,2.29, ?ll=…).
 */
export function parseCoordinates(input: string): { lat: number; lng: number } | null {
  const text = input.trim()
  const patterns = [
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/, // exact place pin in Google URLs
    /@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/, // map viewport center
    /[?&](?:q|ll|query|destination)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i,
    /^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/, // bare "lat, lng"
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (!m) continue
    const lat = Number(m[1])
    const lng = Number(m[2])
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng }
  }
  return null
}

/** Google Maps place URLs carry the name in the path: /maps/place/Eiffel+Tower/@… */
function nameFromMapsUrl(input: string): string | null {
  const m = input.match(/\/maps\/place\/([^/@?]+)/)
  if (!m) return null
  try {
    return decodeURIComponent(m[1].replace(/\+/g, " "))
  } catch {
    return null
  }
}

type NominatimResult = {
  lat: string
  lon: string
  display_name: string
  osm_type?: string
  osm_id?: number
  name?: string
  extratags?: Record<string, string> | null
  namedetails?: Record<string, string> | null
}

/** Asked through our server, which adds a User-Agent, waits a second between questions, and keeps the answers. */
const NOMINATIM = "/api/nominatim"

function toCandidate(r: NominatimResult): Candidate {
  const parts = r.display_name.split(", ")
  // With no POI name, the first part is often just a house number ("11") — pair it with the street.
  const fallback = /^[\d\s\-/]+[a-z]?$/i.test(parts[0]) && parts[1] ? `${parts[0]} ${parts[1]}` : parts[0]
  return {
    name: r.name || fallback,
    address: r.display_name,
    lat: Number(r.lat),
    lng: Number(r.lon),
    wikidata: r.extratags?.wikidata,
  }
}

async function reverseGeocode(lat: number, lng: number, signal?: AbortSignal): Promise<Candidate> {
  const fallback: Candidate = {
    name: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    address: t("Dropped pin"),
    lat,
    lng,
  }
  try {
    const res = await fetch(`${NOMINATIM}/reverse?format=jsonv2&extratags=1&lat=${lat}&lon=${lng}&accept-language=${searchLanguage()}`, { signal })
    if (!res.ok) return fallback
    const r = (await res.json()) as NominatimResult & { error?: string }
    if (r.error) return fallback
    return { ...toCandidate(r), lat, lng }
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e
    return fallback
  }
}

const PHOTON = "https://photon.komoot.io/api/"
const PHOTON_LANGS = ["en", "de", "fr"]
/** Map furniture that shares a landmark's name but is never what someone is looking for. */
const NOISE = new Set(["bus_stop", "stop", "stop_position", "traffic_signals", "motorway_junction", "construction", "map", "guidepost"])

type PhotonFeature = {
  geometry: { coordinates: [number, number] }
  properties: {
    osm_type: string
    osm_id: number
    osm_value?: string
    name?: string
    housenumber?: string
    street?: string
    district?: string
    city?: string
    state?: string
    country?: string
  }
}

type Match = { key: string; candidate: Candidate; /** What it's called in every language, when known. */ names?: string[] }

/** Photon turns some sites away (any on vercel.app, for one). After a refusal, leave it alone for a while. */
const PHOTON_PAUSE_MS = 10 * 60_000
let photonPausedUntil = 0

/** Photon: search-as-you-type over OpenStreetMap that ranks places near `near` first. */
async function searchPhoton(text: string, near: MapView | null, signal?: AbortSignal): Promise<Match[]> {
  if (Date.now() < photonPausedUntil) throw new Error(msg("Press Enter to search."))
  const lang = searchLanguage().slice(0, 2)
  const params = new URLSearchParams({ q: text, limit: "10", lang: PHOTON_LANGS.includes(lang) ? lang : "en" })
  if (near) {
    params.set("lat", String(near.lat))
    params.set("lon", String(near.lng))
    params.set("zoom", String(Math.round(near.zoom)))
  }
  const res = await fetch(`${PHOTON}?${params}`, { signal }).catch((e) => {
    // A refusal reaches the page as a plain network error.
    if (!signal?.aborted && navigator.onLine) photonPausedUntil = Date.now() + PHOTON_PAUSE_MS
    throw e
  })
  if (!res.ok) throw new Error(msg("Search failed"))
  const { features } = (await res.json()) as { features: PhotonFeature[] }
  return features.flatMap(({ geometry, properties: p }) => {
    if (NOISE.has(p.osm_value ?? "")) return []
    const street = [p.housenumber, p.street].filter(Boolean).join(" ")
    const name = p.name || street
    if (!name) return []
    const address = [...new Set([street, p.district, p.city, p.state, p.country])].filter((x) => x && x !== name)
    const [lng, lat] = geometry.coordinates
    return [{ key: `${p.osm_type}${p.osm_id}`, candidate: { name, address: address.join(", ") || name, lat, lng } }]
  })
}

/** Geoapify when there is a key. Photon needs none, but only answers some sites. */
const searchFast = useGeoapify ? autocomplete : searchPhoton

/** Nominatim: slower and stricter, but better at full addresses. Its usage policy forbids search-as-you-type. */
async function searchNominatim(text: string, near: MapView | null, signal?: AbortSignal, /** Only finds places this near. */ withinKm?: number): Promise<Match[]> {
  const params = new URLSearchParams({ format: "jsonv2", limit: "6", extratags: "1", namedetails: "1", q: text })
  if (near) {
    // A preference, not a limit: places outside the box are still found.
    const dLat = withinKm ? withinKm / 111 : 0.5
    const dLng = withinKm ? dLat / Math.max(Math.cos((near.lat * Math.PI) / 180), 0.1) : 0.5
    params.set("viewbox", [near.lng - dLng, near.lat + dLat, near.lng + dLng, near.lat - dLat].join(","))
    if (withinKm) params.set("bounded", "1")
  }
  const res = await fetch(`${NOMINATIM}/search?${params}`, {
    signal,
    headers: { "Accept-Language": searchLanguage() },
  })
  if (!res.ok) throw new Error(msg("Search failed"))
  const results = (await res.json()) as NominatimResult[]
  if (!Array.isArray(results)) throw new Error(msg("Search failed"))
  return results.map((r) => ({ key: `${r.osm_type?.[0]?.toUpperCase()}${r.osm_id}`, candidate: toCandidate(r), names: Object.values(r.namedetails ?? {}) }))
}

/** "Fushimi Inari-taisha" and "Fushimi Inari Taisha" are the same name, and so are ノスタ and のすた. */
export const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/[\u3041-\u3096]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) + 0x60))

/** Interleaves result lists, collapsing the same place found twice. */
function merge(...lists: Match[][]): Match[] {
  const out: Match[] = []
  for (let i = 0; i < Math.max(...lists.map((l) => l.length)); i++) {
    for (const m of lists.map((l) => l[i])) {
      if (!m) continue
      const same = out.find(
        (o) =>
          o.key === m.key ||
          (plain(o.candidate.name) === plain(m.candidate.name) &&
            distanceKm(o.candidate, m.candidate) < 0.1),
      )
      if (same) same.candidate.wikidata ??= m.candidate.wikidata
      else out.push(m)
    }
  }
  return out
}

/** Results while typing carry no Wikidata id (used for photos), so look it up once a place is picked. */
async function withWikidata({ key, candidate }: Match): Promise<Candidate> {
  if (candidate.wikidata) return candidate
  try {
    // OpenStreetMap's own ids are a letter and a number, like N123.
    if (useGeoapify && !/^[NWR]\d+$/.test(key)) return { ...candidate, ...(await photoSources(key)) }
    const res = await fetch(`${NOMINATIM}/lookup?format=jsonv2&extratags=1&osm_ids=${key}`, {
      signal: AbortSignal.timeout(3000),
    })
    const [r] = (await res.json()) as NominatimResult[]
    return { ...candidate, wikidata: r?.extratags?.wikidata }
  } catch {
    return candidate
  }
}

const toSuggestion = (m: Match): Suggestion => ({
  id: m.key,
  name: m.candidate.name,
  address: m.candidate.address,
  resolve: () => withWikidata(m),
})

/** Suggestions while typing, preferring places near what the map shows. */
export async function suggestPlaces(query: string, signal?: AbortSignal): Promise<Suggestion[]> {
  const matches = await searchFast(query.trim(), getSearchBias(), signal).catch(() => {
    signal?.throwIfAborted()
    // Nominatim still works, but only for searches someone asks for.
    throw new Error(msg("Press Enter to search."))
  })
  return merge(matches).slice(0, 6).map(toSuggestion)
}

async function searchByName(text: string, near: MapView | null, signal?: AbortSignal): Promise<Suggestion[]> {
  const settled = await Promise.allSettled([searchFast(text, near, signal), searchNominatim(text, near, signal)])
  signal?.throwIfAborted()
  const lists = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
  // One engine being down is fine; both is an error.
  if (lists.length === 0) throw (settled[0] as PromiseRejectedResult).reason
  return merge(...lists).slice(0, 8).map(toSuggestion)
}

/**
 * Resolve whatever the user typed or pasted into candidate places.
 * Coordinates and map links resolve directly; anything else searches
 * OpenStreetMap through Nominatim and Geoapify or Photon together.
 */
export async function searchLocations(query: string, signal?: AbortSignal): Promise<Suggestion[]> {
  const q = query.trim()
  if (!q) return []

  const urlName = nameFromMapsUrl(q)
  const coords = parseCoordinates(q)
  if (coords) {
    const place = await reverseGeocode(coords.lat, coords.lng, signal)
    const c = urlName ? { ...place, name: urlName } : place
    return [{ id: `${c.lat},${c.lng}`, name: c.name, address: c.address, resolve: async () => c }]
  }

  if (/^https?:\/\//i.test(q) && !urlName) {
    throw new Error(msg("That link doesn't contain a location. Open it in your browser, then paste the full address-bar link."))
  }
  return searchByName(urlName ?? q, getSearchBias(), signal)
}

export type Named = Candidate & { /** Adds what finds its photo. */ resolve: () => Promise<Candidate> }

/** Nominatim allows one question a second. */
const NOMINATIM_GAP_MS = 1100
let nominatimFree: Promise<unknown> = Promise.resolve()

/** Whether a place on the map goes by this name. Its name there may add the branch. */
export function isCalled(onMap: string, wanted: string) {
  if (wanted.length >= 4 && onMap.startsWith(wanted)) return true
  const [short, long] = onMap.length < wanted.length ? [onMap, wanted] : [wanted, onMap]
  // Much shorter is only a part that many share, like "Ramen".
  return long.includes(short) && short.length >= (long.length * 2) / 3
}

/**
 * The place with one of these names in an area, or null: the search always comes up with something, however different.
 * The last name should be the one in the area's own language, as most places are on the map with that.
 */
export async function findNamed(names: string[], area: { lat: number; lng: number; radiusKm: number }, signal: AbortSignal): Promise<Named | null> {
  const near = { lat: area.lat, lng: area.lng, zoom: 14 }
  const wanted = names.map(plain).filter(Boolean)
  const pick = (matches: Match[]) => {
    const inArea = matches
      .map((m) => ({ m, km: distanceKm(m.candidate, area), called: [m.candidate.name, ...(m.names ?? [])].map(plain).filter(Boolean) }))
      // Farther away, it's another place with the same name.
      .filter(({ km }) => km <= area.radiusKm)
      .sort((a, b) => a.km - b.km)
    const match = (inArea.find(({ called }) => called.some((n) => wanted.includes(n))) ?? inArea.find(({ called }) => called.some((n) => wanted.some((w) => isCalled(n, w)))))?.m
    return match && { ...match.candidate, resolve: () => withWikidata(match) }
  }
  const quick = (await Promise.all(names.map((name) => searchFast(name, near, signal).catch(() => [])))).flat()
  signal.throwIfAborted()
  const found = pick(quick)
  if (found) return found
  const mine = nominatimFree.then(() => (signal.aborted ? [] : searchNominatim(names.at(-1)!, near, signal, area.radiusKm).catch(() => [])))
  nominatimFree = mine.then(() => !signal.aborted && new Promise((resolve) => setTimeout(resolve, NOMINATIM_GAP_MS)))
  return pick(await mine) ?? null
}

/** Straight-line distance in kilometres. */
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

export function formatDistance(km: number) {
  if (km < 1) return `${Math.round(km * 1000)} m`
  if (km < 10) return `${km.toFixed(1)} km`
  return `${Math.round(km)} km`
}

/** "2026-03-14" → "Sat, Mar 14" (local time, no timezone shift). */
export function formatDayDate(iso: string) {
  if (!iso) return ""
  const [y, m, d] = iso.split("-").map(Number)
  if (!y || !m || !d) return ""
  return new Date(y, m - 1, d).toLocaleDateString(dateLocale(), { weekday: "short", month: "short", day: "numeric" })
}

/** Today where the user is, as an ISO date. */
export function todayIso() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
}

/** The day after an ISO date, or "" if there is none. */
export function nextIsoDate(iso: string) {
  if (!iso) return ""
  const [y, m, d] = iso.split("-").map(Number)
  const next = new Date(y, m - 1, d + 1)
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`
}

export function addDays(iso: string, n: number) {
  const date = new Date(`${iso}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + n)
  return date.toISOString().slice(0, 10)
}

/** "Jan 10 – 12" ("10 – 12 ene" in Spanish), or "Jan 30 – Feb 2" across months. */
export function formatDateRange(from: string, to: string) {
  const show = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(locale(), { month: "short", day: "numeric", timeZone: "UTC" })
  if (getLang() === "es" && from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))} – ${show(to)}`
  return `${show(from)} – ${from.slice(0, 7) === to.slice(0, 7) ? `${Number(to.slice(8))}${getLang() === "zh" ? "日" : ""}` : show(to)}`
}
