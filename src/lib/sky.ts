import type { AskSky, Budget, Spot } from "@shared/api"
import { LIMITS, SkyEvent } from "../../shared/api"
import type { z } from "zod"
import type { SentFile } from "./chat-files"
import { ApiRequestError, failureOf, unreachable } from "./api"
import { distanceKm, findNamed, plain, todayIso, type Named } from "./geo"
import { findsOnGoogle } from "./google"
import { findOnGoogle } from "./google-find"
import { loadFilters } from "./hotels"
import { getLang } from "./i18n"
import { priceNow, type DatedHotel, type Turn } from "./sky-chat"
import type { Category, Day, Place } from "./types"

/** Asks Sky, the AI, and finds the spots it answers with on the map. */

/** A spot that was found on the map. */
export type FoundSpot = Spot & Named & { id: string; /** It's a hotel that came with a price. */ hotel?: DatedHotel }

export const PLATFORMS: Record<NonNullable<Spot["source"]>["platform"], string> = { tiktok: "TikTok", instagram: "Instagram", youtube: "YouTube" }

/** Sky takes a while, but not this long. */
const TIMEOUT_MS = 90_000

/** How far back Sky remembers, and how far back also what was said about each spot. */
const REMEMBER = 30
const REMEMBER_SAID = 8

const TAKEN_BACK = "(The traveller took back everything this answer changed in the trip.)"

/** What was said about a spot, or what a hotel cost if that's still about right. */
function detailOf(spot: FoundSpot) {
  const hotel = priceNow(spot)
  return hotel ? `${hotel.night} ${hotel.currency} a night, ${hotel.total} in all, ${hotel.checkIn} to ${hotel.checkOut}` : spot.said
}

export function earlierOf(turns: Turn[]): NonNullable<z.input<typeof AskSky>["earlier"]> {
  const answered = turns.filter((turn) => (turn.answer || turn.undone) && !turn.sample).slice(-REMEMBER)
  return answered.map(({ question, saw, answer, spots, missing, undone }, i) => ({
    question,
    files: saw,
    // First, so that it's still there when a long answer is cut.
    answer: [undone && TAKEN_BACK, answer].filter(Boolean).join("\n").slice(0, 4000),
    spots: [
      ...spots.map((s) => {
        const detail = i >= answered.length - REMEMBER_SAID && detailOf(s)
        return (detail ? `${s.name}: ${detail}` : s.name).slice(0, 800)
      }),
      ...missing,
    ].slice(0, 20),
  }))
}

type Area = Extract<z.output<typeof SkyEvent>, { type: "spots" }>["area"]

export type AskedTrip = { name: string; places: Place[]; days: Day[]; categories: Category[]; budget?: Budget }

/** The trip with the ids Sky needs to change something in it. */
export function tripOf({ name, places, days, categories, budget }: AskedTrip): z.input<typeof AskSky>["trip"] {
  const names = new Map(places.map((p) => [p.id, p.name]))
  return {
    name,
    places: places.map(({ id, name, address, lat, lng, meal, categoryId, booking, cost, notes }) => ({
      id,
      name,
      address,
      lat,
      lng,
      meal,
      categoryId,
      booking,
      cost,
      notes: notes?.slice(0, LIMITS.askedNotes),
    })),
    days: days.map((d) => {
      // The two lists have to match.
      const stopIds = d.placeIds.filter((id) => names.has(id))
      return { id: d.id, name: d.name, date: d.date, stops: stopIds.map((id) => names.get(id)!), stopIds }
    }),
    categories: categories.map(({ id, name }) => ({ id, name })),
    budget,
  }
}

/** The same as under Stay. */
const COUNTRY = /-([A-Z]{2})\b/.exec(navigator.language)?.[1] ?? "US"

/** For hotel prices: what they last chose under Stay, and the country their browser says they're from. */
function stayOf(): z.input<typeof AskSky>["stay"] {
  const { currency, adults, rooms } = loadFilters()
  return { currency, adults, rooms, country: COUNTRY }
}

/** The question goes with what's planned and was asked before, so the answer can fit around it. */
export async function* askSky(question: string, files: SentFile[], turns: Turn[], trip: AskedTrip, signal: AbortSignal, more: Pick<z.input<typeof AskSky>, "screen" | "went"> = {}): AsyncGenerator<z.output<typeof SkyEvent>> {
  const body: z.input<typeof AskSky> = { question, files, earlier: earlierOf(turns), language: getLang(), trip: tripOf(trip), stay: stayOf(), today: todayIso(), ...more }
  let res: Response
  try {
    res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
  } catch {
    throw unreachable()
  }
  if (!res.ok || !res.body) throw failureOf(res.status, await res.text().catch(() => ""))

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = ""
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw unreachable()
      })
      // It always ends by saying so. Otherwise it broke off.
      if (done) throw unreachable()
      const lines = (rest + value).split("\n")
      rest = lines.pop()!
      for (const line of lines) {
        const event = SkyEvent.parse(JSON.parse(line))
        if (event.type === "done") return
        if (event.type === "error") throw new ApiRequestError(500, event.code, event.message)
        yield event
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/** Near enough to be the same place, when the names agree too. */
const SAME_KM = 0.3
const isPlanned = (spot: Named, places: Place[]) =>
  places.some((p) => distanceKm(p, spot) < SAME_KM && (plain(p.name).includes(plain(spot.name)) || plain(spot.name).includes(plain(p.name))))

/** Wider than the area Sky named, for a place someone asks for by name. */
const WIDER_KM = 1000

/** Finds a spot. With `wider`, also in the region around it if it isn't in the area. "missing" when nothing matches well enough: no pin is better than one in the wrong place. */
export async function locate(spot: Spot, area: Area, places: Place[], signal: AbortSignal, wider = false): Promise<FoundSpot | "planned" | "missing"> {
  const names = [spot.name, spot.localName].filter(Boolean)
  const onOsm = async () => (await findNamed(names, area, signal)) ?? (wider ? findNamed(names, { ...area, radiusKm: Math.max(area.radiusKm, WIDER_KM) }, signal) : null)
  const found = await (findsOnGoogle()
    ? findOnGoogle(spot, area, signal)
        .then((at) => at ?? (wider ? findOnGoogle(spot, area, signal, true) : null))
        .catch((e: unknown) => {
        signal.throwIfAborted()
        // Its limit may be reached, or the key not allow it.
        console.warn("Google couldn't look up a spot:", e)
        return onOsm()
      })
    : onOsm())
  if (!found) return "missing"
  // OSM answers with its own name; the trip keeps the one Sky gave, as with Google.
  return isPlanned(found, places) || isPlanned({ ...found, name: spot.name }, places) ? "planned" : { ...spot, ...found, name: spot.name, id: crypto.randomUUID() }
}
