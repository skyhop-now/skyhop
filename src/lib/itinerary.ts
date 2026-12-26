import * as Contract from "../../shared/api"
import type { FullItinerary, Trip } from "../../shared/api"
import type { Change } from "./sync"
import type { Category, Day, Place, TravelLeg, TravelStep } from "./types"
import { msg } from "./i18n"
const FILE_TYPE = "skyhop-itinerary"

/** Raise this when a change means older versions of the app can't read the file. */
const FILE_VERSION = 1
const MAX_BYTES = 10_000_000

/** What an itinerary file holds: the trip and how it looked, so it opens the way it was exported. */
export type Itinerary = Omit<Trip, "display"> & { display: Contract.Display & { sidebarWidth?: number } }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

// ---- Making a trip fit the contract ----
// Trips from before accounts, or from a file, can hold anything the app once allowed. The server only takes what's in
// shared/api.ts, so everything is made to fit here, keeping as much as possible.

/** Shortens, and leaves out what the database can't store: null characters and halves of emoji. */
const clip = (v: unknown, max: number) =>
  typeof v === "string" ? v.slice(0, max).replace(/\0|\p{Surrogate}/gu, "") : ""
const titled = (v: unknown, max: number, fallback: string) => clip(typeof v === "string" ? v.trim() : "", max).trim() || fallback
const items = (v: unknown) => (Array.isArray(v) ? v.filter(isObject) : [])
/** Half an address or id is no use, so it's all or nothing. */
const whole = (v: unknown, max: number) => (typeof v === "string" && v !== "" && v.length <= max && clip(v, max) === v ? v : undefined)
const words = (v: unknown) => clip(v, 500) || undefined
/** Leaves out empty fields. */
const given = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T

export const cleanCategoryName = (name: unknown) => titled(name, 200, "Category")
export const cleanDayName = (name: unknown) => titled(name, 200, "Day")
export const cleanNotes = (notes: unknown) => clip(notes, 20_000) || undefined
/** Null when it has no name of its own. */
export const cleanItineraryName = (name: unknown) => titled(name, 60, "") || null

/** Everything about a place except what it belongs to. */
export function cleanPlace(p: Record<string, unknown>) {
  const meal = Contract.Meal.safeParse(p.meal)
  const createdAt = Math.round(Number(p.createdAt))
  return given({
    name: clip(p.name, 500),
    address: clip(p.address, 1000),
    lat: Number(p.lat),
    // The map can be scrolled around the world more than once.
    lng: Math.abs(Number(p.lng)) <= 180 ? Number(p.lng) : ((((Number(p.lng) + 180) % 360) + 360) % 360) - 180,
    wikidata: whole(p.wikidata, 50),
    googlePlaceId: whole(p.googlePlaceId, 500),
    website: whole(p.website, 2000),
    meal: meal.success ? meal.data : undefined,
    booking: Contract.Booking.safeParse(p.booking).data,
    notes: cleanNotes(p.notes),
    cost: Contract.Cost.safeParse(p.cost).data,
    createdAt: createdAt >= 0 && createdAt <= 253_402_300_799_999 ? createdAt : Date.now(),
  })
}

/** Gives each item an id the server takes, and remembers what the old one became. */
function identify(list: Record<string, unknown>[]) {
  const ids = new Map<unknown, string>()
  const used = new Set<string>()
  const named = list.map((item) => {
    const ok = Contract.Id.safeParse(item.id)
    const id = ok.success && !used.has(ok.data) ? ok.data : crypto.randomUUID()
    used.add(id)
    if (!ids.has(item.id)) ids.set(item.id, id)
    return { item, id }
  })
  return { named, idOf: (old: unknown) => ids.get(old) }
}

const unique = <T,>(list: (T | undefined)[]) => [...new Set(list.filter((x) => x !== undefined))]

function cleanLegs(legs: unknown, placeId: (old: unknown) => string | undefined): TravelLeg[] {
  const seen = new Set<string>()
  return items(legs)
    .flatMap((leg) => {
      const steps = items(leg.steps).map((s) => given({ ...s, line: words(s.line), from: words(s.from), to: words(s.to), toward: words(s.toward) }))
      const fits = Contract.TravelLeg.safeParse(
        given({
          fromId: placeId(leg.fromId),
          toId: placeId(leg.toId),
          minutes: leg.minutes,
          steps,
          noTransit: leg.noTransit ?? undefined,
          others: leg.others ?? undefined,
        }),
      )
      const pair = `${placeId(leg.fromId)} ${placeId(leg.toId)}`
      // Travel notes can be worked out again, so an odd one is simply left out.
      if (!fits.success || seen.has(pair)) return []
      seen.add(pair)
      return [fits.data]
    })
    .slice(0, Contract.LIMITS.stops)
}

/** Any saved or imported trip, made to fit the contract. */
export function toTrip(raw: unknown): Trip {
  const from = isObject(raw) ? raw : {}
  const categories = identify(items(from.categories))
  const places = identify(items(from.places).filter((p) => typeof p.lat === "number" && Math.abs(p.lat) <= 90 && Number.isFinite(p.lng)))
  const days = identify(items(from.days))

  const cleanCategories = categories.named.map(({ item, id }): Category => ({
    id,
    name: cleanCategoryName(item.name),
    color: typeof item.color === "string" && /^#[0-9a-f]{6}$/i.test(item.color) ? item.color : Contract.FIRST_CATEGORIES[0].color,
  }))
  // A place without a category is kept, in the first one.
  if (places.named.length && !cleanCategories.length) cleanCategories.push(Contract.FIRST_CATEGORIES[0])

  const budget = Contract.Budget.safeParse(from.budget).data
  const look = isObject(from.display) ? from.display : {}
  const list = (v: unknown) => (Array.isArray(v) ? v : [])
  /** Sections start folded, so without a list all of them are. */
  const folded = (v: unknown, idOf: (old: unknown) => string | undefined, sections: { id: string }[]) =>
    Array.isArray(v) ? unique(v.map(idOf)) : sections.map((s) => s.id)
  return {
    categories: cleanCategories,
    places: places.named.map(({ item, id }): Place => ({ id, ...cleanPlace(item), categoryId: categories.idOf(item.categoryId) ?? cleanCategories[0].id })),
    days: days.named.map(({ item, id }): Day => {
      const legs = cleanLegs(item.legs, places.idOf)
      return {
        id,
        name: cleanDayName(item.name),
        date: Contract.CreateDay.shape.date.safeParse(item.date).data ?? "",
        placeIds: unique(list(item.placeIds).map(places.idOf)).slice(0, Contract.LIMITS.stops),
        ...(legs.length > 0 && { legs }),
      }
    }),
    ...(budget && { budget }),
    display: {
      view: look.view === "days" || look.view === "stay" ? look.view : "places",
      categoryFilter: categories.idOf(look.categoryFilter) ?? "all",
      dayFilter: days.idOf(look.dayFilter) ?? "all",
      collapsedCategories: folded(look.collapsedCategories, categories.idOf, cleanCategories),
      collapsedDays: folded(look.collapsedDays, days.idOf, days.named),
    },
  }
}

// ---- Changing a trip ----

/** A new itinerary, the same as the server makes. Maps follow the person making it: it's theirs. */
export function newItinerary({ id, name, trip, maps = "google", ratings = true }: { id: string; name: string | null; trip?: Trip; maps?: FullItinerary["maps"]; ratings?: boolean }): FullItinerary {
  const now = new Date().toISOString()
  return { categories: Contract.FIRST_CATEGORIES, places: [], days: [], display: Contract.FIRST_DISPLAY, ...trip, id, name, createdAt: now, updatedAt: now, maps, ratings }
}

const without = (id: string) => (x: { id: string }) => x.id !== id
const add = <T extends { id: string }>(list: T[], item: T) => (list.some((x) => x.id === item.id) ? list : [...list, item])
/** Any that aren't listed go at the end. */
const sorted = <T extends { id: string }>(list: T[], ids: string[]) => unique([...ids.map((id) => list.find((x) => x.id === id)), ...list])
const patch = <T extends { id: string }>(list: T[], id: string, change: (item: T) => T) => list.map((x) => (x.id === id ? change(x) : x))

/** A place that's gone is off every day, and so are the ways to and from it. */
function prune(days: Day[], places: Place[]): Day[] {
  const ids = new Set(places.map((p) => p.id))
  return days.map((d) => ({
    ...d,
    placeIds: d.placeIds.filter((id) => ids.has(id)),
    ...(d.legs && { legs: d.legs.filter((l) => ids.has(l.fromId) && ids.has(l.toId)) }),
  }))
}

/**
 * Does to the trip on screen what the server will do when it gets the change. Changes to other things leave it as it
 * is, and making one twice is the same as making it once, so waiting changes can be put on top of a fresh copy.
 */
export function applyChange(trip: FullItinerary, { method, path, body }: Change): FullItinerary {
  const [address, query] = path.split("?")
  const [, root, itineraryId, kind = "", id = "", part = "", stopId = ""] = address.split("/")
  if (root !== "itineraries" || itineraryId !== trip.id) return trip
  const { categories, places, days } = trip
  const onDay = (change: (day: Day) => Day) => ({ ...trip, days: patch(days, id, change) })

  switch (`${method} ${kind}${part && "/"}${part}`) {
    case "PATCH ": {
      const { name, display, budget } = body as { name?: string; display?: Partial<Contract.Display>; budget?: Contract.Budget | null }
      return { ...trip, name: name ?? trip.name, display: { ...trip.display, ...display }, budget: budget === undefined ? trip.budget : (budget ?? undefined) }
    }
    case "PUT trip":
      // One without a budget takes the old one away too.
      return { ...trip, budget: undefined, ...(body as Trip) }

    case "POST categories":
      return { ...trip, categories: add(categories, body as Category) }
    case "PATCH categories":
      return { ...trip, categories: patch(categories, id, (c) => ({ ...c, ...(body as Partial<Category>) })) }
    case "DELETE categories": {
      const left = places.filter((p) => p.categoryId !== id)
      return { ...trip, categories: categories.filter(without(id)), places: left, days: prune(days, left) }
    }

    case "PUT categories":
      return { ...trip, categories: sorted(categories, (body as { categoryIds: string[] }).categoryIds) }
    case "PUT categories/places": {
      // The same as on the server: they swap places among themselves, and nothing else moves.
      const here = new Map(places.filter((p) => p.categoryId === id).map((p) => [p.id, p]))
      const order = unique([...(body as { placeIds: string[] }).placeIds.filter((x) => here.has(x)), ...here.keys()])
      let i = 0
      return { ...trip, places: places.map((p) => (here.has(p.id) ? here.get(order[i++])! : p)) }
    }

    case "POST places": {
      const { place, dayIds } = body as { place: Place; dayIds: string[] }
      // Already there, or its category was deleted meanwhile.
      if (places.some((p) => p.id === place.id) || !categories.some((c) => c.id === place.categoryId)) return trip
      return { ...trip, places: [...places, place], days: days.map((d) => (dayIds.includes(d.id) ? { ...d, placeIds: [...d.placeIds, place.id] } : d)) }
    }
    case "PATCH places":
      return {
        ...trip,
        places: patch(places, id, (p) => Object.fromEntries(Object.entries({ ...p, ...(body as object) }).filter(([, v]) => v !== null)) as Place),
      }
    case "DELETE places": {
      // What was to take over from it isn't there.
      const instead = new URLSearchParams(query).get("instead")
      if (instead !== null && !places.some((p) => p.id === instead)) return trip
      const left = places.filter(without(id))
      return { ...trip, places: left, days: prune(days, left) }
    }

    case "POST days":
      return { ...trip, days: add(days, { ...(body as Day), placeIds: [] }) }
    case "PUT days":
      return { ...trip, days: sorted(days, (body as { dayIds: string[] }).dayIds) }
    case "PATCH days":
      return onDay((d) => ({ ...d, ...(body as Partial<Day>) }))
    case "DELETE days":
      return { ...trip, days: days.filter(without(id)) }
    case "PUT days/stops":
      // Stops another device added stay, at the end, like on the server.
      if (!stopId) return onDay((d) => ({ ...d, placeIds: unique([...(body as { placeIds: string[] }).placeIds, ...d.placeIds]) }))
      return places.some((p) => p.id === stopId) ? onDay((d) => (d.placeIds.includes(stopId) ? d : { ...d, placeIds: [...d.placeIds, stopId] })) : trip
    case "DELETE days/stops":
      return onDay((d) => ({ ...d, placeIds: d.placeIds.filter((x) => x !== stopId) }))
    case "PUT days/route":
      return onDay((d) => {
        const { placeIds, legs } = body as Pick<Day, "placeIds" | "legs">
        return { ...d, placeIds: unique([...placeIds, ...d.placeIds]), legs }
      })
  }
  return trip
}

// ---- Reading a file ----
// It may come from anyone, so every field is checked and anything unknown is left out.

type Check = (v: unknown) => boolean
/** One check for every field of `T`: adding a field to the type without one fails the build. */
type Shape<T> = { [K in keyof Required<T>]: Check }

const text: Check = (v) => typeof v === "string"
const id: Check = (v) => typeof v === "string" && v !== ""
const number: Check = (v) => Number.isFinite(v)
const within = (max: number): Check => (v) => typeof v === "number" && Math.abs(v) <= max
const oneOf = (...options: string[]): Check => (v) => options.includes(v as string)
const optional = (check: Check): Check => (v) => v === undefined || v === null || check(v)
const list = (check: Check): Check => (v) => Array.isArray(v) && v.every(check)
const matches = (pattern: RegExp): Check => (v) => typeof v === "string" && pattern.test(v)
const shaped = <T,>(shape: Shape<T>): Check => (v) =>
  isObject(v) && Object.entries<Check>(shape).every(([key, check]) => check(v[key]))

const CATEGORY: Shape<Category> = { id, name: text, color: matches(/^#[0-9a-f]{6}$/i) }

const PLACE: Shape<Place> = {
  id,
  name: text,
  address: text,
  lat: within(90),
  lng: within(180),
  wikidata: optional(text),
  googlePlaceId: optional(text),
  website: optional(text),
  categoryId: id,
  meal: optional(oneOf("breakfast", "lunch", "dinner", "night", "unsure")),
  booking: optional(oneOf("needed", "done")),
  notes: optional(text),
  cost: optional((v) => Contract.Cost.safeParse(v).success),
  createdAt: number,
}

const STEP: Shape<TravelStep> = {
  mode: oneOf("walk", "bike", "train", "subway", "tram", "bus", "ferry", "flight"),
  minutes: number,
  line: optional(text),
  from: optional(text),
  to: optional(text),
  toward: optional(text),
}

const OTHER: Shape<NonNullable<TravelLeg["others"]>[number]> = { mode: oneOf("walk", "bike", "transit"), minutes: number }

const LEG: Shape<TravelLeg> = {
  fromId: id,
  toId: id,
  minutes: number,
  steps: list(shaped(STEP)),
  noTransit: optional((v) => typeof v === "boolean"),
  others: optional(list(shaped(OTHER))),
}

const DAY: Shape<Day> = {
  id,
  name: text,
  date: matches(/^(\d{4}-\d{2}-\d{2})?$/),
  placeIds: list(id),
  legs: optional(list(shaped(LEG))),
}

function readList<T extends { id: string }>(value: unknown, shape: Shape<T>): T[] {
  if (!list(shaped(shape))(value)) throw new Error(msg("This itinerary file is damaged."))
  const items = (value as Record<string, unknown>[]).map(
    (item) => Object.fromEntries(Object.keys(shape).filter((k) => item[k] !== undefined && item[k] !== null).map((k) => [k, item[k]])) as T,
  )
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new Error(msg("This itinerary file is damaged."))
  return items
}

/** Throws an error whose message can be shown to the person importing. */
export async function readItinerary(file: File): Promise<Itinerary> {
  const notOurs = new Error(msg("This isn't a SkyHop itinerary."))
  if (file.size > MAX_BYTES) throw notOurs
  let data: unknown
  try {
    data = JSON.parse(await file.text())
  } catch {
    throw notOurs
  }
  if (!isObject(data) || data.type !== FILE_TYPE || typeof data.version !== "number") throw notOurs
  if (data.version > FILE_VERSION) throw new Error(msg("This file is from a newer version of SkyHop. Refresh the page and try again."))

  const trip = toTrip({
    categories: readList(data.categories, CATEGORY),
    places: readList(data.places, PLACE),
    days: readList(data.days, DAY),
    budget: data.budget,
    display: data.display,
  })
  if (!Contract.Trip.safeParse(trip).success || new Blob([JSON.stringify(trip)]).size > Contract.LIMITS.bodyBytes) throw new Error(msg("This itinerary is too big to import."))
  const width = isObject(data.display) ? data.display.sidebarWidth : undefined
  return { ...trip, display: { ...trip.display, ...(number(width) && { sidebarWidth: width as number }) } }
}

// ---- Writing a file ----

export function downloadItinerary(itinerary: Itinerary) {
  const data = { type: FILE_TYPE, version: FILE_VERSION, ...itinerary }
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }))
  const now = new Date()
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
  const link = document.createElement("a")
  link.href = url
  link.download = `skyhop-itinerary-${date}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
