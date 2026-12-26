import path from "node:path"
import { PGlite } from "@electric-sql/pglite"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import { Hono } from "hono"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import * as schema from "../server/db/schema.js"
import { ApiFailure, type Env } from "../server/http.js"
import { itineraries } from "../server/routes/itineraries.js"
import { FIRST_CATEGORIES, FIRST_DISPLAY, LIMITS, SkyEdit, SkyHotel, type Day, type FullItinerary, type Place } from "../shared/api.js"

// The browser's code has its own TypeScript settings, so it's loaded without its types here.
const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)

type Request = { method: string; path: string; body?: unknown }
const open = vi.hoisted(() => ({ trip: null as unknown, sent: [] as unknown[] }))
vi.mock("../src/lib/library", async () => {
  const { applyChange } = (await import(/* @vite-ignore */ `../src/lib/${"itinerary"}.ts`)) as { applyChange: (trip: unknown, change: object) => unknown }
  const change = (method: string, url: string, body?: unknown) => {
    const made = { method, path: `/itineraries/${(open.trip as { id: string }).id}${url}`, body }
    open.trip = applyChange(open.trip, made)
    open.sent.push(made)
  }
  return {
    change,
    getTrip: () => open.trip,
    setDisplay: (display: object) => change("PATCH", "", { display }),
    renameItinerary: (name: string) => change("PATCH", "", { name }),
    useData: () => null,
    getSettings: () => null,
  }
})
const trip = () => open.trip as FullItinerary
const sent = () => (open.sent as Request[]).filter((r) => !(r.body && "display" in (r.body as object) && r.method === "PATCH"))

const db = drizzle(new PGlite(), { schema })
const app = new Hono<Env>()
app.use(async (c, next) => {
  c.set("db", db as unknown as Env["Variables"]["db"])
  c.set("user", { id: "ann", name: "ann", email: "ann@example.com", image: null })
  await next()
})
app.route("/itineraries", itineraries)
app.onError((e, c) => c.json({ error: String(e) }, e instanceof ApiFailure ? e.status : 500))

type Undo = { undo(): boolean; hasChanges(): boolean }
type Actions = Record<string, (...args: unknown[]) => unknown>
let edit: {
  applyEdits(edits: SkyEdit[], signal: AbortSignal): { changed: number; skipped: number; dayIds: string[] }
  addHotel(hotel: SkyHotel, put: { dayIds: string[]; replaces: string | null }, signal: AbortSignal): { placeId: string; dayIds: string[] }
  startUndo(): Undo
}
let sky: { buildMore(...args: unknown[]): { put(stop: object, index: number): void; finish(): { id: string }[] }; buildTrip: (typeof sky)["buildMore"]; routeDays(days: { id: string }[], signal: AbortSignal): Promise<boolean> }
let me: Actions

const signal = new AbortController().signal
const place = (id: string, over: Partial<Place> = {}): Place => ({ id, name: `The ${id}`, address: "", lat: id.charCodeAt(0) / 10, lng: 135, categoryId: "destinations", createdAt: 1, ...over })
const leg = (fromId: string, toId: string) => ({ fromId, toId, minutes: 5, steps: [{ mode: "walk" as const, minutes: 5 }] })
const yen = (amount: number, estimate = true) => ({ amount, currency: "JPY", estimate })
const start = (): FullItinerary => ({
  id: "trip",
  name: "Osaka",
  createdAt: "",
  updatedAt: "",
  maps: "google",
  ratings: true,
  categories: [...FIRST_CATEGORIES],
  places: [
    place("castle", { notes: "Go early", cost: yen(1200), booking: "done" }),
    place("hotel", { categoryId: "stays" }),
    place("museum"),
    place("ramen", { categoryId: "eat", meal: "lunch" }),
    place("tower"),
    place("zoo"),
  ],
  days: [
    { id: "d1", name: "Day 1", date: "2027-04-02", placeIds: ["castle", "museum", "ramen"], legs: [leg("castle", "museum"), leg("museum", "ramen")] },
    { id: "d2", name: "Day 2", date: "2027-04-03", placeIds: ["tower", "castle"] },
    { id: "d3", name: "Day 3", date: "2027-04-04", placeIds: ["museum"] },
  ],
  budget: { amount: 100_000, currency: "JPY" },
  display: FIRST_DISPLAY,
})
/** Without what doesn't count: how it's looked at, and whether a list is empty or not there. */
const contents = ({ name, budget, categories, places, days }: FullItinerary) =>
  JSON.parse(JSON.stringify({ name, budget, categories, places: places.toSorted((a, b) => a.categoryId.localeCompare(b.categoryId)), days: days.map((d) => ({ ...d, legs: (d.legs ?? []).toSorted((a, b) => (a.fromId + a.toId).localeCompare(b.fromId + b.toId)) })) })) as object
const stops = (id: string) => trip().days.find((d) => d.id === id)?.placeIds
const has = (id: string) => trip().places.some((p) => p.id === id)
/** Only what the server may send. */
const doIt = (...edits: object[]) => edit.applyEdits(edits.map((e) => SkyEdit.parse(e)), signal)

let first: FullItinerary
const begin = (over: Partial<FullItinerary> = {}) => {
  open.trip = first = { ...start(), ...over }
  open.sent = []
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: path.resolve(import.meta.dirname, "../server/db/migrations") })
  await db.insert(schema.user).values({ id: "ann", name: "ann", email: "ann@example.com" })
})
beforeEach(async () => {
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => node, createTextNode: () => node, addEventListener: () => {} })
  begin()
  edit = (await load("sky-edit")) as typeof edit
  sky = (await load("sky-trip")) as typeof sky
  me = ((await load("store")) as { actions: Actions }).actions
})

/** Everything the browser sent goes to the real routes, twice each, and has to end up the same there. */
afterEach(async () => {
  if (trip().id !== "trip") return
  const id = crypto.randomUUID()
  const call = (method: string, url: string, body?: unknown) => app.request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) })
  const { categories, places, days, budget, display, name } = first
  expect((await call("POST", "/itineraries", { id, name, trip: { categories, places, days, budget, display } })).status).toBe(201)
  for (const { method, path: url, body } of open.sent as Request[])
    for (const _ of [1, 2]) {
      const res = await call(method, url.replace("/itineraries/trip", `/itineraries/${id}`), body)
      expect(res.ok, `${method} ${url}: ${res.ok || (await res.text())}`).toBe(true)
    }
  expect(contents((await (await call("GET", `/itineraries/${id}`)).json()) as FullItinerary)).toEqual(contents(trip()))
})

test("removes and moves stops", () => {
  expect(doIt({ op: "removePlace", placeId: "museum" }, { op: "removeStop", dayId: "d2", placeId: "castle" })).toEqual({ changed: 2, skipped: 0, dayIds: ["d1"] })
  expect([stops("d1"), stops("d2"), stops("d3")]).toEqual([["castle", "ramen"], ["tower"], []])
  doIt({ op: "moveStop", placeId: "tower", fromDayId: "d2", toDayId: "d1", afterId: "castle", first: false })
  doIt({ op: "moveStop", placeId: "zoo", fromDayId: null, toDayId: "d1", afterId: null, first: true })
  expect([stops("d1"), stops("d2")]).toEqual([["zoo", "castle", "tower", "ramen"], []])
  doIt({ op: "moveStop", placeId: "zoo", fromDayId: "d1", toDayId: "d1", afterId: null, first: false })
  expect(stops("d1")).toEqual(["castle", "tower", "ramen", "zoo"])
  // The ones that aren't listed stay where they are.
  doIt({ op: "orderDay", dayId: "d1", placeIds: ["ramen", "gone", "castle"] })
  expect(stops("d1")).toEqual(["ramen", "tower", "castle", "zoo"])
})

test("changes places, days, categories, the name and the budget", () => {
  const { changed } = doIt(
    { op: "updatePlace", placeId: "castle", name: "Osaka Castle", notes: null, booking: "needed", cost: null, categoryId: "nowhere" },
    { op: "updateDay", dayId: "d1", date: "2027-05-01" },
    { op: "addDay", name: "Rest", date: "" },
    { op: "addCategory", name: "Bars" },
    { op: "updateCategory", categoryId: "eat", name: "Food" },
    { op: "renameTrip", name: "Kansai" },
    { op: "setBudget", budget: { amount: 5, currency: "USD" } },
    { op: "removeDay", dayId: "d3" },
    { op: "removeCategory", categoryId: "stays" },
  )
  expect(changed).toBe(9)
  expect(trip().places[0]).toEqual(place("castle", { name: "Osaka Castle", booking: "needed" }))
  expect(trip().days.map((d) => [d.name, d.date])).toEqual([["Day 1", "2027-05-01"], ["Day 2", "2027-04-03"], ["Rest", ""]])
  expect(trip().categories.map((c) => c.name).toSorted()).toEqual(["Bars", "Destinations", "Food"])
  expect(has("hotel")).toBe(false)
  expect([trip().name, trip().budget]).toEqual(["Kansai", { amount: 5, currency: "USD" }])
})

test("another date or other stops need a new route, but only on days that had one", () => {
  expect(doIt({ op: "updateDay", dayId: "d1", date: "2027-05-01" }, { op: "updateDay", dayId: "d2", date: "2027-05-02" }).dayIds).toEqual(["d1"])
  begin()
  expect(doIt({ op: "removeStop", dayId: "d1", placeId: "ramen" }).dayIds).toEqual([])
  begin()
  expect(doIt({ op: "swapDays", dayId: "d1", withDayId: "d2" }).dayIds).toEqual(["d1", "d2"])
  expect(trip().days.map((d) => [d.name, d.placeIds])).toEqual([["Day 1", ["tower", "castle"]], ["Day 2", ["castle", "museum", "ramen"]], ["Day 3", ["museum"]]])
})

test("what's gone or done already is skipped, without a request", () => {
  const edits = [
    { op: "removePlace", placeId: "zoo" },
    { op: "removeStop", dayId: "d2", placeId: "castle" },
    { op: "moveStop", placeId: "museum", fromDayId: "d3", toDayId: "d2", afterId: null, first: true },
    { op: "orderDay", dayId: "d1", placeIds: ["ramen", "museum", "castle"] },
    { op: "updatePlace", placeId: "tower", notes: "High", cost: yen(5) },
    { op: "addDay", name: "Day 4", date: "" },
    { op: "updateDay", dayId: "d1", name: "Start" },
    { op: "removeDay", dayId: "d3" },
    { op: "addCategory", name: "Bars" },
    { op: "updateCategory", categoryId: "eat", color: "#000000" },
    { op: "removeCategory", categoryId: "stays" },
    { op: "renameTrip", name: "Kansai" },
    { op: "setBudget", budget: null },
  ]
  expect(doIt(...edits)).toMatchObject({ changed: edits.length, skipped: 0 })
  const [after, requests] = [contents(trip()), sent().length]
  expect(doIt(...edits)).toMatchObject({ changed: 0, skipped: edits.length })
  expect(doIt({ op: "swapDays", dayId: "d1", withDayId: "nope" }, { op: "updatePlace", placeId: "nope", notes: "x" })).toMatchObject({ changed: 0, skipped: 2 })
  expect(contents(trip())).toEqual(after)
  expect(sent()).toHaveLength(requests)
})

test("a stop they took off a day themselves isn't put on another", () => {
  expect(doIt({ op: "moveStop", placeId: "zoo", fromDayId: "d1", toDayId: "d2", afterId: null, first: false })).toMatchObject({ skipped: 1 })
  expect(stops("d2")).toEqual(["tower", "castle"])
})

test("nothing happens once it was stopped", () => {
  const ctrl = new AbortController()
  ctrl.abort()
  expect(() => edit.applyEdits([{ op: "removePlace", placeId: "zoo" }], ctrl.signal)).toThrow()
  expect(() => edit.addHotel(hotel, { dayIds: ["d1"], replaces: null }, ctrl.signal)).toThrow()
  expect(open.sent).toEqual([])
})

const hotel = SkyHotel.parse({ name: "Grand Inn", address: "Umeda", lat: 34.7, lng: 135.49, night: 9000, total: 18000, nights: 2, currency: "JPY", site: "Booking.com", url: "https://www.trivago.com/x", checkIn: "2027-04-02", checkOut: "2027-04-04" })

test("a hotel ends each night's day, with its live price", () => {
  const { placeId, dayIds } = edit.addHotel(hotel, { dayIds: ["d1", "d2", "gone"], replaces: null }, signal)
  expect(trip().places.find((p) => p.id === placeId)).toMatchObject({ name: "Grand Inn", categoryId: "stays", cost: yen(18000, false) })
  expect([stops("d1")!.at(-1), stops("d2")!.at(-1), stops("d3")]).toEqual([placeId, placeId, ["museum"]])
  expect(dayIds).toEqual(["d1"])
  // Once more, now at another price.
  expect(edit.addHotel({ ...hotel, total: 20000 }, { dayIds: ["d1", "d2"], replaces: null }, signal).placeId).toBe(placeId)
  expect(trip().places.filter((p) => p.categoryId === "stays")).toHaveLength(2)
  expect(trip().places.find((p) => p.id === placeId)!.cost).toEqual(yen(20000, false))
})

test("a hotel takes over from another one, where that was", () => {
  me.addPlaceToDay!("d3", "hotel")
  me.addPlaceToDay!("d3", "zoo")
  const undo = edit.startUndo()
  const before = contents(trip())
  const { placeId } = edit.addHotel(hotel, { dayIds: ["d3", "d2"], replaces: "hotel" }, signal)
  expect([stops("d3"), stops("d2")]).toEqual([["museum", placeId, "zoo"], ["tower", "castle", placeId]])
  expect(has("hotel")).toBe(false)
  expect(undo.undo()).toBe(true)
  expect(contents(trip())).toEqual(before)
})

test("a hotel without its usual category gets one", () => {
  begin({ categories: FIRST_CATEGORIES.filter((c) => c.id !== "stays"), places: start().places.filter((p) => p.id !== "hotel") })
  const { placeId } = edit.addHotel(hotel, { dayIds: [], replaces: null }, signal)
  const { categoryId } = trip().places.find((p) => p.id === placeId)!
  expect(trip().categories.find((c) => c.id === categoryId)!.name).toBe("Accommodations")
})

const spot = (name: string, kind = "sight", lat = 50) => ({ id: `s-${name}`, name, kind, address: "", lat, lng: 1, localName: "", said: "", source: null, mustBook: false })
const more = (kind = "sight") => sky.buildMore({ type: "more", kind, count: 1, day: null, category: "" }, signal, () => {}, () => false)

test("a new place takes over from the old one on all of its days, and only then does that go", () => {
  const undo = edit.startUndo()
  const builder = more()
  expect(has("castle")).toBe(true)
  builder.put({ spot: spot("Garden"), day: 3, meal: null, after: "", replaces: "castle", cost: yen(500) }, 0)
  const added = trip().places.find((p) => p.name === "Garden")!
  expect(added).toMatchObject({ categoryId: "destinations", cost: yen(500) })
  expect([stops("d1"), stops("d2"), stops("d3")]).toEqual([[added.id, "museum", "ramen"], ["tower", added.id], ["museum"]])
  expect(has("castle")).toBe(false)
  expect(trip().places.filter((p) => p.categoryId === "destinations")[0]!.id).toBe(added.id)
  expect(builder.finish()).toEqual([{ id: "d1" }])
  const requests = sent().map((r) => r.method)
  expect(requests.indexOf("DELETE")).toBe(requests.length - 1)
  undo.undo()
  expect(contents(trip())).toEqual(contents(first))
})

test("a new restaurant is for the same meal, and one of another kind goes to its own category", () => {
  more("food").put({ spot: spot("Sushi", "food"), day: null, meal: null, after: "", replaces: "ramen" }, 0)
  const called = (name: string) => trip().places.find((p) => p.name === name)!
  expect(called("Sushi")).toMatchObject({ categoryId: "eat", meal: "lunch" })
  more("food").put({ spot: spot("Udon", "food", 60), day: null, meal: null, after: "", replaces: "museum" }, 0)
  expect(called("Udon")).toMatchObject({ categoryId: "eat" })
  expect(stops("d3")).toEqual([called("Udon").id])
})

test("one that's found to be the same place stays, and one that's gone already is no trouble", () => {
  const { lat, lng, name } = first.places[0]!
  more().put({ spot: { ...spot(name), lat, lng }, day: null, meal: null, after: "", replaces: "castle" }, 0)
  expect(contents(trip())).toEqual(contents(first))
  more().put({ spot: spot("Garden"), day: 3, meal: null, after: "", replaces: "gone" }, 0)
  expect(stops("d3")).toEqual(["museum", trip().places.at(-1)!.id])
})

test("a place that was saved already can take over, and Undo doesn't delete it", () => {
  const undo = edit.startUndo()
  const { lat, lng, name } = first.places.find((p) => p.id === "zoo")!
  more().put({ spot: { ...spot(name), lat, lng }, day: null, meal: null, after: "", replaces: "museum" }, 0)
  expect([stops("d1"), stops("d3")]).toEqual([["castle", "zoo", "ramen"], ["zoo"]])
  undo.undo()
  expect(contents(trip())).toEqual(contents(first))
})

// ---- Undo ----

test("undo puts back everything, also a day and a category from the middle", () => {
  const undo = edit.startUndo()
  expect(undo.hasChanges()).toBe(false)
  expect(undo.undo()).toBe(false)
  doIt(
    { op: "removeDay", dayId: "d2" },
    { op: "removeCategory", categoryId: trip().categories[1]!.id },
    { op: "removePlace", placeId: "castle" },
    { op: "updatePlace", placeId: "tower", notes: "High", categoryId: "eat" },
    { op: "addDay", name: "Rest", date: "" },
    { op: "addCategory", name: "Bars" },
    { op: "updateDay", dayId: "d1", date: "" },
    { op: "renameTrip", name: "Kansai" },
    { op: "setBudget", budget: null },
  )
  expect(undo.hasChanges()).toBe(true)
  expect(undo.undo()).toBe(true)
  expect(contents(trip())).toEqual(contents(first))
  expect([undo.hasChanges(), undo.undo()]).toEqual([false, false])
})

test("undo never sends the whole trip, which would overwrite what another device changed", () => {
  const undo = edit.startUndo()
  doIt({ op: "removeDay", dayId: "d1" }, { op: "removeCategory", categoryId: "stays" })
  undo.undo()
  expect(contents(trip())).toEqual(contents(first))
  expect(sent().some((r) => r.path.endsWith("/trip/trip"))).toBe(false)
  expect(sent().map((r) => r.path)).toEqual(expect.arrayContaining(["/itineraries/trip/days", "/itineraries/trip/categories"]))
})

test("a stop on a full day is replaced, and with no room for another place the old one stays", () => {
  const extra = Array.from({ length: LIMITS.stops - 1 }, (_, i) => place(`x${i}`, { lat: 60 + i / 10 }))
  begin({ places: [...start().places, ...extra], days: [{ id: "d1", name: "Day 1", date: "", placeIds: ["castle", ...extra.map((p) => p.id)] }] })
  more().put({ spot: spot("Garden", "sight", 50), day: 1, meal: null, after: "", replaces: "castle" }, 0)
  expect(trip().places.find((p) => p.id === stops("d1")![0])!.name).toBe("Garden")
  expect([stops("d1")!.length, has("castle")]).toEqual([LIMITS.stops, false])

  const full = Array.from({ length: LIMITS.places - start().places.length }, (_, i) => place(`y${i}`, { lat: 60 + (i % 100) / 10, name: `Y${i}` }))
  begin({ places: [...start().places, ...full] })
  expect(more().put({ spot: spot("Garden", "sight", 50), day: 1, meal: null, after: "", replaces: "castle" }, 0)).toBe(false)
  expect(edit.addHotel(hotel, { dayIds: [], replaces: "hotel" }, signal)).toBeNull()
  expect(open.sent.filter((r) => (r as Request).method !== "PATCH")).toEqual([])
})

test("a place that's replaced only goes on the server if the new one could be saved there", () => {
  more().put({ spot: spot("Garden", "sight", 50), day: 1, meal: null, after: "", replaces: "castle" }, 0)
  const garden = trip().places.find((p) => p.name === "Garden")!
  expect(sent().at(-1)).toMatchObject({ method: "DELETE", path: `/itineraries/trip/places/castle?instead=${garden.id}` })
})

test("a second stay at the same hotel is added to its cost", () => {
  begin({ days: [...start().days, { id: "d8", name: "Later", date: "2027-04-12", placeIds: [] }] })
  const { placeId } = edit.addHotel(hotel, { dayIds: ["d1", "d2"], replaces: null }, signal)
  edit.addHotel({ ...hotel, total: 7000, nights: 1, checkIn: "2027-04-12", checkOut: "2027-04-13" }, { dayIds: ["d8"], replaces: null }, signal)
  expect(trip().places.find((p) => p.id === placeId)!.cost).toEqual(yen(25000, false))
})

test("a route for a date that's been undone isn't saved", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 500 }))
  // A short walk apart, so there's a way without looking up trains.
  begin({ places: start().places.map((p, i) => ({ ...p, lat: 34.7, lng: 135.5 + i / 1000 })) })
  const undo = edit.startUndo()
  const { dayIds } = doIt({ op: "updateDay", dayId: "d1", date: "2027-05-01" })
  const routing = sky.routeDays(dayIds.map((id) => ({ id })), signal)
  undo.undo()
  const requests = open.sent.length
  await routing
  expect(open.sent).toHaveLength(requests)
  expect(contents(trip())).toEqual(contents(first))
})

test("undo of small things only sends those, as another device may have changed the rest", () => {
  const undo = edit.startUndo()
  doIt({ op: "removePlace", placeId: "castle" }, { op: "removeDay", dayId: "d3" }, { op: "swapDays", dayId: "d1", withDayId: "d2" })
  undo.undo()
  expect(contents(trip())).toEqual(contents(first))
  expect(sent().some((r) => r.path.endsWith("/trip/trip"))).toBe(false)
})

test("undo leaves what they changed themselves, before and after Sky did", () => {
  const undo = edit.startUndo()
  me.updatePlace!("zoo", { notes: "Theirs first" })
  doIt({ op: "removePlace", placeId: "museum" }, { op: "updatePlace", placeId: "zoo", booking: "needed" }, { op: "updatePlace", placeId: "castle", notes: "Sky's", booking: "needed" }, { op: "setBudget", budget: null })
  me.updatePlace!("castle", { notes: "Theirs" })
  me.updateDay!("d2", { name: "Free" })
  const own = me.addPlace!({ name: "Own", address: "", lat: 1, lng: 1 }, "eat", ["d1"]) as Place
  me.setBudget!({ amount: 7, currency: "EUR" })
  doIt({ op: "removeStop", dayId: "d1", placeId: "ramen" })
  me.removePlaceFromDay!("d2", "tower")
  expect(undo.undo()).toBe(true)
  const at = (id: string) => trip().places.find((p) => p.id === id)!
  expect(at("zoo")).toEqual(place("zoo", { notes: "Theirs first" }))
  expect(at("castle")).toMatchObject({ notes: "Theirs", booking: "done" })
  expect(trip().days.map((d) => [d.name, d.placeIds])).toEqual([["Day 1", ["castle", "museum", "ramen", own.id]], ["Free", ["castle"]], ["Day 3", ["museum"]]])
  expect(trip().budget).toEqual({ amount: 7, currency: "EUR" })
})

test("undo leaves a stop where they moved it, and their order", () => {
  const undo = edit.startUndo()
  doIt({ op: "moveStop", placeId: "ramen", fromDayId: "d1", toDayId: "d2", afterId: null, first: true })
  me.removePlaceFromDay!("d2", "ramen")
  me.addPlaceToDay!("d3", "ramen")
  me.moveStop!("d1", "castle", 1)
  undo.undo()
  expect([stops("d1"), stops("d2"), stops("d3")]).toEqual([["museum", "castle"], ["tower", "castle"], ["museum", "ramen"]])
})

test("undo takes a whole trip out again, but not what they've made theirs", () => {
  const plan = { type: "trip", name: "2 days in Kyoto", days: 2, start: "" }
  const fill = () => {
    const builder = sky.buildTrip(plan, signal, () => {})
    ;["Temple", "Gate", "Garden"].forEach((name, i) => builder.put({ spot: spot(name, "sight", 50 + i), day: i === 2 ? 2 : 1, meal: null, after: "" }, i))
    const { lat, lng, name } = first.places[0]!
    builder.put({ spot: { ...spot(name), lat, lng }, day: 1, meal: null, after: "" }, 3)
    builder.finish()
  }
  const all = edit.startUndo()
  fill()
  expect(trip().days).toHaveLength(5)
  all.undo()
  expect(contents(trip())).toEqual(contents(first))

  const undo = edit.startUndo()
  fill()
  const temple = trip().places.find((p) => p.name === "Temple")!
  me.updatePlace!(temple.id, { notes: "Really want this" })
  undo.undo()
  expect(trip().places.map((p) => p.name)).toEqual([...first.places.map((p) => p.name), "Temple"])
  expect(trip().categories.at(-1)!.name).toBe("2 days in Kyoto")
  expect(trip().days.map((d) => d.placeIds)).toEqual([...first.days.map((d) => d.placeIds), [temple.id]])
})

test("routes that come in later are undone too, and still belong to their own answer", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 500 }))
  const undo = edit.startUndo()
  const { dayIds } = doIt({ op: "orderDay", dayId: "d1", placeIds: ["museum", "castle", "ramen"] })
  const routing = sky.routeDays(dayIds.map((id) => ({ id })), signal)
  // While it's being worked out, a change to that day needs a new one.
  expect(dayIds).toEqual(["d1"])
  const next = edit.startUndo()
  await routing
  expect(next.hasChanges()).toBe(false)
  undo.undo()
  expect(contents(trip())).toEqual(contents(first))
})

test("undo does nothing in another trip", () => {
  const undo = edit.startUndo()
  doIt({ op: "removePlace", placeId: "zoo" })
  open.trip = { ...start(), id: "other" }
  open.sent = []
  expect([undo.hasChanges(), undo.undo()]).toEqual([false, false])
  expect(open.sent).toEqual([])
})

test("a trip that had no name gets the one that was shown", () => {
  begin({ name: null })
  const undo = edit.startUndo()
  doIt({ op: "renameTrip", name: "Kansai" })
  undo.undo()
  expect(trip().name).toBe("My itinerary")
})

test("whatever Sky does, undo brings back the same trip", () => {
  // The same "random" edits every time.
  let seed = 7
  const pick = <T,>(list: readonly T[]) => list[(seed = (seed * 16807) % 2147483647) % list.length]!
  for (let round = 0; round < 150; round++) {
    begin()
    const undo = edit.startUndo()
    for (let i = 0; i < 6; i++) {
      const [p, q, d, e, c] = [pick(first.places).id, pick(first.places).id, pick(first.days).id, pick(first.days).id, pick(first.categories).id]
      const from = trip().days.find((x: Day) => x.placeIds.includes(p))?.id ?? null
      const one = pick([
        { op: "removePlace", placeId: p },
        { op: "removeStop", dayId: d, placeId: p },
        { op: "moveStop", placeId: p, fromDayId: from, toDayId: d, afterId: p === q ? null : q, first: false },
        { op: "moveStop", placeId: p, fromDayId: from, toDayId: d, afterId: null, first: true },
        { op: "orderDay", dayId: d, placeIds: [q, p] },
        { op: "updatePlace", placeId: p, categoryId: c, meal: null, cost: yen(i) },
        { op: "addDay", name: `New ${i}`, date: "" },
        { op: "updateDay", dayId: d, date: "" },
        { op: "removeDay", dayId: d },
        { op: "swapDays", dayId: d, withDayId: d === e ? "none" : e },
        { op: "removeCategory", categoryId: c },
      ])
      doIt(one)
      if (pick([true, false, false])) more().put({ spot: spot(`New ${round} ${i}`, "sight", 40 + i), day: 1, meal: null, after: "", replaces: q }, i)
    }
    undo.undo()
    expect(contents(trip()), JSON.stringify(sent())).toEqual(contents(first))
  }
})
