import { eq, lt } from "drizzle-orm"
import type { Db } from "./db/client.js"
import { geocodeCache } from "./db/schema.js"
import { ApiFailure } from "./http.js"

/**
 * OpenStreetMap's Nominatim, asked from the server so every request has a User-Agent, waits its turn, and is kept.
 * The usage policy: https://operations.osmfoundation.org/policies/nominatim/
 */

const NOMINATIM = "https://nominatim.openstreetmap.org"
const AGENT = "SkyHop/1.0 (https://skyhop.now; support@skyhop.now)"
/** Nominatim allows one question a second for the whole application. */
const GAP_MS = 1100
/** Answers are kept this long. */
export const KEEP_MS = 30 * 86_400_000
const PATHS = new Set(["search", "reverse", "lookup"])

let nextAt = 0
let slot: Promise<unknown> = Promise.resolve()

const waitTurn = () => {
  const mine = slot.then(async () => {
    const wait = Math.max(0, nextAt - Date.now())
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
    nextAt = Date.now() + GAP_MS
  })
  slot = mine.catch(() => {})
  return mine
}

const asked = (path: string, params: URLSearchParams) => {
  const copy = new URLSearchParams(params)
  copy.delete("lang")
  const lang = params.get("lang") || params.get("accept-language") || ""
  return `${path}?${copy}&lang=${lang}`
}

async function fromNominatim(path: string, params: URLSearchParams, lang: string) {
  await waitTurn()
  const url = `${NOMINATIM}/${path}?${params}`
  const res = await fetch(url, {
    headers: { "User-Agent": AGENT, Accept: "application/json", "Accept-Language": lang || "en" },
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new ApiFailure("unavailable", "OpenStreetMap isn't answering. Try again in a minute.")
  return (await res.json()) as unknown
}

/** Asks Nominatim, or gives back what was kept. */
export async function askNominatim(db: Db, path: string, params: URLSearchParams): Promise<unknown> {
  if (!PATHS.has(path)) throw new ApiFailure("not_found", "There's nothing here.")
  const lang = params.get("accept-language") || params.get("lang") || "en"
  const key = asked(path, params).slice(0, 500)
  const [kept] = await db.select({ body: geocodeCache.body, at: geocodeCache.at }).from(geocodeCache).where(eq(geocodeCache.key, key))
  if (kept && Date.now() - kept.at.getTime() < KEEP_MS) return kept.body
  const body = await fromNominatim(path, params, lang)
  await db
    .insert(geocodeCache)
    .values({ key, body, at: new Date() })
    .onConflictDoUpdate({ target: geocodeCache.key, set: { body, at: new Date() } })
  if (Math.random() < 0.02) await db.delete(geocodeCache).where(lt(geocodeCache.at, new Date(Date.now() - KEEP_MS)))
  return body
}
