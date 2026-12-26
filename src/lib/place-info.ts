import { useEffect, useState } from "react"
import { distanceKm } from "./geo"
import { showsRatings } from "./google"
import { findGooglePhoto } from "./google-photos"
import type { Candidate } from "./types"
import { findYelpPhoto } from "./yelp-photos"
import { getLang, locale } from "./i18n"

/** What a lookup needs, so search results can show a photo before they're saved. */
type Place = Candidate

/** Photo + short description for a place: Wikipedia first, then Wikimedia Commons, then Google (if configured). */
export type PlaceInfo = {
  image: string | null
  /** The photo is of the surroundings, not the place, and must be labelled that way. */
  nearby?: boolean
  /** Who to credit for the photo, when the source asks for it. */
  credit?: string
  /** The business's Yelp page, when the photo is Yelp's: it must be linked with their logo. */
  yelpUrl?: string
  description: string | null
  /** Short Wikidata-style blurb, e.g. "National garden in Tokyo, Japan". */
  tagline: string | null
  url: string | null
}

const EMPTY: PlaceInfo = { image: null, description: null, tagline: null, url: null }
/** Raise this when what was kept may be wrong. */
const CACHE_KEY = "skyhop:place-info:v3"
const API = "https://en.wikipedia.org/w/api.php"

type WikiPage = {
  title: string
  description?: string
  extract?: string
  thumbnail?: { source: string }
  coordinates?: { lat: number; lon: number }[]
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()

/**
 * How well an article title matches the place name, 0–1. Strict on purpose: "Tokyo" must not
 * match "Park Hyatt Tokyo", nor "Meiji Jingu Stadium" match "Meiji Jingu".
 */
function nameMatch(placeName: string, title: string) {
  const a = normalize(placeName)
  const b = normalize(title)
  if (!a || !b) return 0
  if (a.replace(/ /g, "") === b.replace(/ /g, "")) return 1
  const ta = new Set(a.split(" ").filter((t) => t.length > 1))
  const tb = new Set(b.split(" ").filter((t) => t.length > 1))
  if (ta.size === 0 || tb.size === 0) return 0
  const shared = [...tb].filter((t) => ta.has(t)).length
  // Every extra word on either side counts against the match.
  return shared / Math.max(ta.size, tb.size)
}

const PAGE_PROPS =
  "prop=pageimages%7Cextracts%7Cdescription%7Ccoordinates&piprop=thumbnail&pithumbsize=480&exintro=1&explaintext=1&exsentences=2&exlimit=max&format=json&formatversion=2&origin=*"

async function query(params: string, signal: AbortSignal): Promise<WikiPage[]> {
  const res = await fetch(`${API}?action=query&${params}&${PAGE_PROPS}`, { signal })
  if (!res.ok) return []
  const data = (await res.json()) as { query?: { pages?: WikiPage[] } }
  return data.query?.pages ?? []
}

const SOMEWHERE_TO_GO =
  /\b(restaurants?|caf[eé]s?|coffeehouses?|bakery|bakeries|patisserie|bars?|pubs?|night ?clubs?|brewery|hotels?|hostels?|resorts?|museums?|galler(y|ies)|theat(re|er)s?|cinemas?|shops?|stores?|retailers?|malls?|markets?|supermarkets?|parks?|gardens?|beach(es)?|temples?|shrines?|church(es)?|monuments?|landmarks?)\b/i

/**
 * For an article that doesn't say where it is on the map. Chains don't, but nor do things that only share the name: a
 * nightclub called Boomerang isn't a boomerang. So it must be somewhere to go, or mention where this place is.
 */
function isPlace(place: Place, { description = "", extract = "" }: WikiPage) {
  const about = ` ${normalize(`${description} ${extract}`)} `
  const parts = place.address.split(",").map(normalize)
  return SOMEWHERE_TO_GO.test(description) || parts.some((part) => part.length >= 4 && !/\d/.test(part) && about.includes(` ${part} `))
}

function best(place: Place, pages: WikiPage[], maxKm: number) {
  let found: WikiPage | null = null
  let score = 0
  for (const p of pages) {
    const c = p.coordinates?.[0]
    if (c && distanceKm(place, { lat: c.lat, lng: c.lon }) > maxKm) continue
    if (!c && !isPlace(place, p)) continue
    const s = nameMatch(place.name, p.title)
    if (s > score) {
      score = s
      found = p
    }
  }
  // Only accept a real name match: a neighbouring article's photo would be misleading.
  return score >= 0.75 ? found : null
}

/** English Wikipedia title for a Wikidata item, if it has one. */
async function enwikiTitle(wikidata: string, signal: AbortSignal): Promise<string | null> {
  const res = await fetch(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(wikidata)}&props=sitelinks&sitefilter=enwiki&format=json&origin=*`,
    { signal },
  )
  if (!res.ok) return null
  const data = (await res.json()) as { entities?: Record<string, { sitelinks?: { enwiki?: { title: string } } }> }
  return data.entities?.[wikidata]?.sitelinks?.enwiki?.title ?? null
}

function toInfo(page: WikiPage): PlaceInfo {
  return {
    image: page.thumbnail?.source ?? null,
    description: page.extract?.trim() || null,
    tagline: page.description ?? null,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, "_"))}`,
  }
}

/** The same article in the app's language, when there is one. */
async function inLanguage(info: PlaceInfo, title: string, signal: AbortSignal): Promise<PlaceInfo> {
  const lang = getLang()
  if (lang === "en") return info
  try {
    const links = await fetch(`${API}?action=query&titles=${encodeURIComponent(title)}&prop=langlinks&lllang=${lang}&format=json&formatversion=2&origin=*`, { signal })
    const { query } = (await links.json()) as { query?: { pages?: { langlinks?: { title: string }[] }[] } }
    const found = query?.pages?.[0]?.langlinks?.[0]?.title
    if (!found) return info
    const res = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(found)}&redirects=1${lang === "zh" ? "&variant=zh-tw" : ""}&${PAGE_PROPS}`, { signal })
    const page = ((await res.json()) as { query?: { pages?: WikiPage[] } }).query?.pages?.[0]
    if (!page?.extract) return info
    return {
      ...info,
      description: page.extract.trim(),
      tagline: page.description ?? null,
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, "_"))}`,
    }
  } catch {
    signal.throwIfAborted()
    return info
  }
}

async function fetchWikipedia(place: Place, signal: AbortSignal): Promise<PlaceInfo> {
  // 0. Exact link from OpenStreetMap, when the place was saved from search.
  if (place.wikidata) {
    const title = await enwikiTitle(place.wikidata, signal)
    if (title) {
      const [page] = await query(`titles=${encodeURIComponent(title)}`, signal)
      if (page && !("missing" in page)) return inLanguage(toInfo(page), page.title, signal)
    }
  }
  // 1. Articles geotagged near the pin, matched by name.
  const nearby = query(`generator=geosearch&ggscoord=${place.lat}%7C${place.lng}&ggsradius=1000&ggslimit=20`, signal)
  // 2. By name, but only accepting results close to the pin. Asked at the same time, as someone is waiting.
  const searched = query(`generator=search&gsrsearch=${encodeURIComponent(place.name)}&gsrlimit=5`, signal)
  searched.catch(() => {}) // Only matters if it's needed.
  const page = best(place, await nearby, 1.5) ?? best(place, await searched, 5)
  return page ? inLanguage(toInfo(page), page.title, signal) : EMPTY
}

type CommonsFile = {
  title: string
  coordinates?: { lat: number; lon: number }[]
  imageinfo?: {
    width?: number
    height?: number
    thumburl?: string
    mime?: string
    extmetadata?: { Artist?: { value: string }; LicenseShortName?: { value: string } }
  }[]
}

/** Only titles that sound like a view of the streets: anything can be photographed near a hotel. */
const A_VIEW = /\b(streets?|avenue|d[oō]ri|station|building|tower|view|skyline|crossing|intersection|bridge|canal|river|park|garden|temple|shrine|market|shopping|district|night|hotel|cityscape|downtown|plaza|square)\b|通|駅|橋|商店街|ビル|夜景|交差点|街|神社|寺/i
const NOT_A_VIEW = /\b(map|plan|logo|sign|signage|plaque|poster|menu|diagram|manhole|statue|portrait|ticket|train|series|interior|platform|taxi|bus|car|toilet|gate|flowers?)\b|地図|看板|案内|電車|改札|ホーム/i

/** A freely licensed photo taken at the pin whose title names the place; with `nearby`, otherwise one from the same streets. */
async function fetchCommonsPhoto(
  place: Place,
  signal: AbortSignal,
  nearby = false,
): Promise<Pick<PlaceInfo, "image" | "credit" | "nearby"> | null> {
  const name = normalize(place.name)
  // Very short names would match unrelated titles.
  if (name.length < 5 && !nearby) return null
  const params = new URLSearchParams({
    action: "query",
    generator: "geosearch",
    ggsnamespace: "6",
    ggsradius: "500",
    ggslimit: "100",
    ggscoord: `${place.lat}|${place.lng}`,
    prop: "imageinfo|coordinates",
    colimit: "100",
    iiprop: "url|mime|size|extmetadata",
    iiurlwidth: "576",
    iiextmetadatafilter: "Artist|LicenseShortName",
    format: "json",
    formatversion: "2",
    origin: "*",
  })
  const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, { signal })
  if (!res.ok) throw new Error(`Commons ${res.status}`)
  const data = (await res.json()) as { query?: { pages?: CommonsFile[] } }
  const photos = (data.query?.pages ?? []).filter((p) => p.imageinfo?.[0].mime === "image/jpeg" && p.imageinfo[0].thumburl)
  const toPhoto = ({ imageinfo }: CommonsFile) => {
    const info = imageinfo![0]
    // The artist field is HTML; keep only its text.
    const artist = new DOMParser().parseFromString(info.extmetadata?.Artist?.value ?? "", "text/html").body.textContent?.trim()
    const credit = [artist, info.extmetadata?.LicenseShortName?.value, "Wikimedia Commons"].filter(Boolean).join(" · ")
    return { image: info.thumburl!, credit }
  }
  const named = name.length >= 5 && photos.find((p) => ` ${normalize(p.title)} `.includes(` ${name} `))
  if (named) return toPhoto(named)
  if (!nearby) return null
  const away = (p: CommonsFile) => {
    const c = p.coordinates?.[0]
    return c ? distanceKm(place, { lat: c.lat, lng: c.lon }) : Infinity
  }
  const views = photos
    .filter((p) => (p.imageinfo![0].width ?? 0) > (p.imageinfo![0].height ?? 0) * 1.2 && A_VIEW.test(p.title) && !NOT_A_VIEW.test(p.title))
    .sort((a, b) => away(a) - away(b))
    .slice(0, 6)
  // Neighbours share the same closest photos, so spread them out by name.
  const pick = views[[...place.name].reduce((n, c) => n + c.codePointAt(0)!, 0) % (views.length || 1)]
  return pick ? { ...toPhoto(pick), nearby: true } : null
}

/** The photo a place's own website uses for link previews, through /api/site-photo (see server/site-photo.ts). */
async function fetchSiteInfo(website: string, signal: AbortSignal): Promise<PlaceInfo | null> {
  const res = await fetch(`/api/site-photo?${new URLSearchParams({ url: website })}`, { signal })
  if (!res.ok || !res.headers.get("content-type")?.includes("json")) return null
  const { image, description } = (await res.json()) as { image: string | null; description: string | null }
  if (!image) return null
  // Hotel sites are often in a language that the app isn't.
  const latin = (s: string) => /^[\u0020-\u024f\u2010-\u2122\s]+$/.test(s)
  const chinese = (s: string) => /\p{Script=Han}/u.test(s) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)
  const readable = description && (latin(description) || (getLang() === "zh" && chinese(description))) ? description : null
  return { image, credit: new URL(website).hostname.replace(/^www\./, ""), description: readable, tagline: null, url: website }
}

/** `cacheable` is false for Google photos (their links expire) and when a source failed, so it's tried again. */
async function fetchPlaceInfo(place: Place, signal: AbortSignal, nearby = false): Promise<{ info: PlaceInfo; cacheable: boolean }> {
  if (place.website) {
    const site = await fetchSiteInfo(place.website, signal).catch(() => {
      signal.throwIfAborted()
      return null
    })
    if (site) return { info: site, cacheable: true }
    // The site may only have been slow, so what's found instead isn't kept for good.
    return { ...(await fetchPlaceInfo({ ...place, website: undefined }, signal, nearby)), cacheable: false }
  }
  // Asked for right away, in case Wikipedia has none. With Google there's nearly always a photo of the place itself.
  const onCommons = fetchCommonsPhoto(place, signal, nearby && !showsRatings())
  onCommons.catch(() => {}) // Handled below, if it's needed.
  let cacheable = true
  const info = await fetchWikipedia(place, signal).catch(() => {
    signal.throwIfAborted()
    // The others may still have a photo.
    cacheable = false
    return EMPTY
  })
  if (info.image) return { info, cacheable: true }
  const commons = () => onCommons
  const sources = showsRatings() ? [commons, findGooglePhoto] : [commons]
  for (const source of sources) {
    try {
      const photo = await source(place, signal)
      if (photo) return { info: { ...info, ...photo }, cacheable: cacheable && source !== findGooglePhoto }
    } catch {
      signal.throwIfAborted()
      cacheable = false
    }
  }
  return { info, cacheable: cacheable && !showsRatings() }
}

/** Restaurants try Yelp first, and fall back to the other sources. */
async function fetchRestaurantInfo(place: Place, signal: AbortSignal): Promise<{ info: PlaceInfo; cacheable: boolean }> {
  const yelp = await findYelpPhoto(place, signal).catch(() => {
    signal.throwIfAborted()
    return null
  })
  // The same photo as before it was saved as a restaurant, which may still be here.
  if (!yelp) return { info: await loadPlaceInfo(place, {}, signal), cacheable: false }
  const info = await fetchWikipedia(place, signal).catch(() => {
    signal.throwIfAborted()
    return EMPTY
  })
  return { info: { ...info, ...yelp }, cacheable: false }
}

/** Yelp's terms allow keeping its content for at most 24 hours. */
const SESSION_MS = 23 * 3_600_000
/** Uncacheable results, kept only in memory so a card doesn't look its photo up twice. */
const session = new Map<string, { info: PlaceInfo; at: number }>()

function readSession(key: string): PlaceInfo | undefined {
  const hit = session.get(key)
  if (hit && Date.now() - hit.at < SESSION_MS) return hit.info
  session.delete(key)
  return undefined
}

function readCache(): Record<string, PlaceInfo> {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}")
  } catch {
    return {}
  }
}

/** What's kept. Without a photo it may be from a plan without Google's, so a plan that has them looks again. */
const readKept = (key: string): PlaceInfo | undefined => {
  const kept = readSession(key) ?? readCache()[key]
  return kept && (kept.image || !showsRatings() || session.has(key)) ? kept : undefined
}

/** Cache by name + rounded position, so renaming a place looks it up again. */
const cacheKey = (p: Place) => `${p.name}@${p.lat.toFixed(4)},${p.lng.toFixed(4)}${p.wikidata ? `#${p.wikidata}` : ""}${p.website ? "#site" : ""}${getLang() === "en" ? "" : `#${locale()}`}`

type Options = { restaurant?: boolean; nearby?: boolean }
const keyFor = (place: Place, { restaurant, nearby }: Options) => cacheKey(place) + (restaurant ? "#restaurant" : "") + (nearby ? "#nearby" : "")

/** Looks up a photo and description for a place, and keeps them for `usePlaceInfo`. */
export async function loadPlaceInfo(place: Place, options: Options, signal: AbortSignal): Promise<PlaceInfo> {
  const key = keyFor(place, options)
  const kept = readKept(key)
  if (kept) return kept
  const { info, cacheable } = await (options.restaurant ? fetchRestaurantInfo(place, signal) : fetchPlaceInfo(place, signal, options.nearby))
  if (cacheable) {
    const cache = readCache()
    cache[key] = info
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache))
  } else session.set(key, { info, at: Date.now() })
  return info
}

/** Looks up (and caches) a photo and description for a place. `undefined` while loading. */
export function usePlaceInfo(place: Place, { restaurant = false, enabled = true, nearby = false } = {}): PlaceInfo | undefined {
  const key = keyFor(place, { restaurant, nearby })
  const [state, setState] = useState<{ key: string; info: PlaceInfo | undefined }>(() => ({
    key,
    info: readKept(key),
  }))
  const info = state.key === key ? state.info : readKept(key)

  useEffect(() => {
    if (!enabled || readSession(key) || readCache()[key]) return
    const ctrl = new AbortController()
    loadPlaceInfo(place, { restaurant, nearby }, ctrl.signal)
      .then((result) => setState({ key, info: result }))
      .catch(() => {
        if (!ctrl.signal.aborted) setState({ key, info: EMPTY })
      })
    return () => ctrl.abort()
    // `restaurant` and the `place` fields that matter are all in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])

  return info
}

/** An OpenStreetMap tile around the place, used when there's no photo. */
export function mapPreviewTile(lat: number, lng: number, zoom = 16) {
  const n = 2 ** zoom
  const x = Math.floor(((lng + 180) / 360) * n)
  const latRad = (lat * Math.PI) / 180
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
  return `https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`
}
