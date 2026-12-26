import path from "node:path"
import { PGlite } from "@electric-sql/pglite"
import { isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import { Hono } from "hono"
import { beforeAll, beforeEach, expect, test } from "vitest"
import * as schema from "../server/db/schema.js"
import { ApiFailure, type Env } from "../server/http.js"
import { itineraries } from "../server/routes/itineraries.js"
import { LIMITS, type FullItinerary, type ItineraryList, type Place, type Trip } from "../shared/api.js"

// The routes alone, with a stand-in for being signed in. tests/api.test.ts goes through the whole app.
const db = drizzle(new PGlite(), { schema })
let me = "ann"

const app = new Hono<Env>()
app.use(async (c, next) => {
  c.set("db", db as unknown as Env["Variables"]["db"])
  c.set("user", { id: me, name: me, email: `${me}@example.com`, image: null })
  await next()
})
app.route("/itineraries", itineraries)
app.onError((e, c) => {
  if (e instanceof ApiFailure) return c.json({ error: { code: e.code, message: e.message } }, e.status)
  console.error(e)
  return c.json({ error: { code: "internal", message: String(e) } }, 500)
})

async function call(method: string, url: string, body?: unknown) {
  const res = await app.request(`/itineraries${url}`, { method, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}
async function ok<T = FullItinerary>(method: string, url: string, body?: unknown, status = 200): Promise<T> {
  const res = await call(method, url, body)
  expect(res.status, JSON.stringify(res.json)?.slice(0, 300)).toBe(status)
  return res.json as T
}
async function refused(status: number, method: string, url: string, body?: unknown) {
  const res = await call(method, url, body)
  expect(res.status, JSON.stringify(res.json)?.slice(0, 300)).toBe(status)
}
const as = async <T>(who: string, run: () => Promise<T>) => {
  const before = me
  me = who
  try {
    return await run()
  } finally {
    me = before
  }
}

const place = (id: string, over: Partial<Place> = {}): Place => ({ id, name: id, address: "", lat: 1.5, lng: 2.25, categoryId: "eat", createdAt: 1_790_000_000_123, ...over })
const leg = (fromId: string, toId: string, minutes = 5) => ({ fromId, toId, minutes, steps: [{ mode: "walk", minutes }] })
const display: Trip["display"] = { view: "days", categoryFilter: "all", dayFilter: "d1", collapsedCategories: ["eat"], collapsedDays: [] }
const trip = (): Trip => ({
  categories: [
    { id: "stays", name: "Stays", color: "#f59e0b" },
    { id: "eat", name: "Eat", color: "#10b981" },
  ],
  places: [place("c", { notes: "", meal: "dinner" }), place("a", { categoryId: "stays", website: "https://example.com" }), place("b")],
  days: [
    { id: "d2", name: "Second", date: "", placeIds: ["b", "a", "c"], legs: [{ ...leg("b", "a"), noTransit: false, others: [] } as never, leg("a", "c") as never] },
    { id: "d1", name: "First", date: "2027-04-02", placeIds: [] },
  ],
  display,
})
const inside = ({ categories, places, days, budget, display }: FullItinerary) => ({ categories, places, days, ...(budget && { budget }), display })

beforeAll(() => migrate(db, { migrationsFolder: path.resolve(import.meta.dirname, "../server/db/migrations") }))
beforeEach(async () => {
  me = "ann"
  await db.delete(schema.user)
  await db.insert(schema.user).values(["ann", "ben"].map((id) => ({ id, name: id, email: `${id}@example.com` })))
})

test("a new itinerary has the usual categories, and sending it again changes nothing", async () => {
  const first = await ok("POST", "", { id: "one", name: null }, 201)
  expect(first).toMatchObject({ id: "one", name: null, places: [], days: [] })
  expect(first.categories.map((c) => c.id)).toEqual(["destinations", "stays", "eat"])
  expect(first.updatedAt).toBe(first.createdAt)
  expect(await ok("POST", "", { id: "one", name: "Other", trip: trip() })).toEqual(first)
  await ok("POST", "", { id: "two", name: "Two", open: false }, 201)
  const list = await ok<ItineraryList>("GET", "")
  expect(list.currentId).toBe("one")
  expect(list.itineraries.map((i) => i.id)).toEqual(["one", "two"])
})

test("a whole trip comes back exactly, and can be replaced twice", async () => {
  expect(inside(await ok("POST", "", { id: "one", name: "One", trip: trip() }, 201))).toEqual(trip())
  await ok("POST", "", { id: "two", name: "Two" }, 201)
  for (let i = 0; i < 2; i++) expect(inside(await ok("PUT", "/two/trip", trip()))).toEqual(trip())
  expect(inside(await ok("GET", "/one"))).toEqual(trip())
  const { itineraries } = await ok<ItineraryList>("GET", "")
  expect(itineraries).toMatchObject([{ placeCount: 3, dayCount: 2 }, { placeCount: 3, dayCount: 2 }])
})

test("trips that don't fit together are refused; repeated stops and legs are dropped", async () => {
  await ok("POST", "", { id: "one", name: "One" }, 201)
  const bad: ((t: Trip) => void)[] = [
    (t) => t.places.push(place("a")),
    (t) => t.categories.push(t.categories[0]),
    (t) => t.days.push(t.days[0]),
    (t) => (t.places[0].categoryId = "nope"),
    (t) => t.days[1].placeIds.push("nope"),
    (t) => (t.days[1].legs = [leg("a", "nope") as never]),
  ]
  for (const spoil of bad) {
    const t = trip()
    spoil(t)
    await refused(400, "PUT", "/one/trip", t)
    await refused(400, "POST", "", { id: "two", name: null, trip: t })
  }
  const t = trip()
  t.days[0].placeIds.push("b")
  t.days[0].legs!.push(leg("b", "a", 99) as never)
  expect(inside(await ok("PUT", "/one/trip", t))).toEqual(trip())
})

test("someone else's itinerary doesn't exist", async () => {
  await ok("POST", "", { id: "one", name: "One", trip: trip() }, 201)
  await as("ben", async () => {
    await ok("POST", "", { id: "bens", name: null }, 201)
    const tries: [string, string, unknown?][] = [
      ["GET", ""],
      ["PATCH", "", { name: "Mine" }],
      ["PUT", "/trip", trip()],
      ["POST", "/categories", { id: "x", name: "X", color: "#000000" }],
      ["PATCH", "/categories/eat", { name: "X" }],
      ["PUT", "/categories/eat/places", { placeIds: [] }],
      ["DELETE", "/categories/eat"],
      ["POST", "/places", { place: place("x") }],
      ["PATCH", "/places/a", { name: "X" }],
      ["DELETE", "/places/a"],
      ["POST", "/days", { id: "x", name: "X", date: "" }],
      ["PATCH", "/days/d1", { name: "X" }],
      ["DELETE", "/days/d1"],
      ["PUT", "/days/d1/stops/a"],
      ["DELETE", "/days/d2/stops/a"],
      ["PUT", "/days/d1/stops", { placeIds: [] }],
      ["PUT", "/days/d1/route", { placeIds: [], legs: [] }],
    ]
    for (const [method, url, body] of tries) await refused(404, method, `/one${url}`, body)
    await refused(409, "POST", "", { id: "one", name: null })
    // Deleting it says the same as deleting one that never was, and does nothing.
    for (const url of ["/one", "/nowhere"]) expect(await ok("DELETE", url)).toEqual({ currentId: "bens" })
  })
  expect(inside(await ok("GET", "/one"))).toEqual(trip())
})

test("deleting opens the neighbour, and after the last one nothing is open", async () => {
  for (const id of ["one", "two", "three"]) await ok("POST", "", { id, name: id }, 201)
  await ok("POST", "", { id: "four", name: "four", open: false }, 201)
  expect(await ok("DELETE", "/three")).toEqual({ currentId: "four" })
  expect(await ok("DELETE", "/one")).toEqual({ currentId: "four" })
  expect(await ok("DELETE", "/four")).toEqual({ currentId: "two" })
  for (let i = 0; i < 2; i++) expect(await ok("DELETE", "/two")).toEqual({ currentId: null })
  expect(await ok<ItineraryList>("GET", "")).toEqual({ currentId: null, itineraries: [], keptTripIds: [] })
})

test("renaming, and merging how it was left", async () => {
  await ok("POST", "", { id: "one", name: null }, 201)
  expect(await ok("PATCH", "/one", { name: " Japan " })).toMatchObject({ name: "Japan", placeCount: 0, dayCount: 0 })
  await ok("PATCH", "/one", { display: { view: "stay" } })
  await ok("PATCH", "/one", { display: { collapsedDays: ["d"] } })
  expect(await ok("GET", "/one")).toMatchObject({ name: "Japan", display: { view: "stay", categoryFilter: "all", collapsedDays: ["d"] } })
})

test("a budget is set, kept and cleared, and goes when another trip takes its place", async () => {
  const budget = { amount: 2000.5, currency: "EUR" }
  await ok("POST", "", { id: "one", name: "One", trip: { ...trip(), budget } }, 201)
  expect(inside(await ok("GET", "/one"))).toEqual({ ...trip(), budget })
  for (let i = 0; i < 2; i++) await ok("PATCH", "/one", { budget: { amount: 0, currency: "JPY" } })
  await ok("PATCH", "/one", { name: "Two" })
  expect(await ok("GET", "/one")).toMatchObject({ name: "Two", budget: { amount: 0, currency: "JPY" } })
  await ok("PATCH", "/one", { budget: null })
  expect(await ok("GET", "/one")).not.toHaveProperty("budget")
  // Really empty in the database, not a null inside the JSON.
  expect(await db.select().from(schema.itinerary).where(isNull(schema.itinerary.budget))).toHaveLength(1)
  expect(inside(await ok("PUT", "/one/trip", { ...trip(), budget }))).toEqual({ ...trip(), budget })
  expect(await ok("PUT", "/one/trip", trip())).not.toHaveProperty("budget")
})

test("what a place costs", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  const cost = { amount: 12_000, currency: "JPY", estimate: true }
  const x = place("x", { cost })
  expect(await ok("POST", "/one/places", { place: x }, 201)).toEqual(x)
  for (let i = 0; i < 2; i++) expect(await ok("PATCH", "/one/places/x", { cost: { ...cost, estimate: false } })).toEqual({ ...x, cost: { ...cost, estimate: false } })
  expect(await ok("PATCH", "/one/places/x", { name: "X" })).toMatchObject({ cost: { estimate: false } })
  expect(await ok("PATCH", "/one/places/x", { cost: null })).not.toHaveProperty("cost")
  expect(await db.select().from(schema.place).where(isNull(schema.place.cost))).toHaveLength(4)
})

test("a deleted place comes back exactly when it's sent again, on its days and in its order", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  const full = place("b", { notes: "Hi", meal: "lunch", booking: "done", cost: { amount: 30, currency: "EUR", estimate: false }, website: "https://example.com", createdAt: 1_600_000_000_001 })
  await ok("DELETE", "/one/places/b", undefined, 204)
  await ok("POST", "/one/places", { place: full, dayIds: ["d2"] }, 201)
  await ok("DELETE", "/one/places/b", undefined, 204)
  expect((await ok("GET", "/one")).days[0]).toEqual({ id: "d2", name: "Second", date: "", placeIds: ["a", "c"], legs: [leg("a", "c")] })
  expect(await ok("POST", "/one/places", { place: full, dayIds: ["d2"] }, 201)).toEqual(full)
  expect(await ok("POST", "/one/places", { place: full, dayIds: ["d2"] })).toEqual(full)
  // It comes back last. Its old order and the ways to and from it are sent after it.
  await ok("PUT", "/one/days/d2/route", { placeIds: ["b", "a", "c"], legs: trip().days[0].legs })
  await ok("PUT", "/one/categories/eat/places", { placeIds: ["c", "b"] })
  const now = await ok("GET", "/one")
  expect(now.places).toEqual([trip().places[0], trip().places[1], full])
  expect(now.days).toEqual(trip().days)
})

test("categories, places and days", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  const museums = { id: "m", name: "Museums", color: "#a855f7" }
  expect(await ok("POST", "/one/categories", museums, 201)).toEqual(museums)
  expect(await ok("POST", "/one/categories", { ...museums, name: "Other" })).toEqual(museums)
  expect(await ok("PATCH", "/one/categories/m", { color: "#000000" })).toEqual({ ...museums, color: "#000000" })
  await refused(404, "PATCH", "/one/categories/nope", { name: "X" })

  const x = place("x", { categoryId: "m", notes: "Hi", meal: "lunch" })
  expect(await ok("POST", "/one/places", { place: x, dayIds: ["d2", "d1", "d1"] }, 201)).toEqual(x)
  expect(await ok("POST", "/one/places", { place: x, dayIds: ["d2"] })).toEqual(x)
  await refused(400, "POST", "/one/places", { place: place("y", { categoryId: "nope" }) })
  await refused(400, "PATCH", "/one/places/x", { categoryId: "nope" })
  await refused(404, "PATCH", "/one/places/nope", { name: "X" })
  const { meal: _, ...rest } = x
  expect(await ok("PATCH", "/one/places/x", { meal: null, notes: "Bye" })).toEqual({ ...rest, notes: "Bye" })

  expect(await ok("POST", "/one/days", { id: "d3", name: "Third", date: "2028-02-29" }, 201)).toEqual({ id: "d3", name: "Third", date: "2028-02-29", placeIds: [] })
  expect(await ok("PATCH", "/one/days/d3", { date: "" })).toEqual({ id: "d3", name: "Third", date: "", placeIds: [] })
  await refused(404, "PATCH", "/one/days/nope", { name: "X" })

  let now = await ok("GET", "/one")
  expect(now.places.map((p) => p.id)).toEqual(["c", "a", "b", "x"])
  expect(now.days.map((d) => d.placeIds)).toEqual([["b", "a", "c", "x"], ["x"], []])
  for (let i = 0; i < 2; i++) await ok("DELETE", "/one/categories/m", undefined, 204)
  for (let i = 0; i < 2; i++) await ok("DELETE", "/one/places/a", undefined, 204)
  for (let i = 0; i < 2; i++) await ok("DELETE", "/one/days/d1", undefined, 204)
  now = await ok("GET", "/one")
  expect(now.places.map((p) => p.id)).toEqual(["c", "b"])
  expect(now.days).toEqual([
    { id: "d2", name: "Second", date: "", placeIds: ["b", "c"] },
    { id: "d3", name: "Third", date: "", placeIds: [] },
  ])
})

test("days and categories in another order", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  for (let i = 0; i < 2; i++) expect(await ok("PUT", "/one/days", { dayIds: ["d1", "gone", "d2"] })).toEqual({ dayIds: ["d1", "d2"] })
  expect((await ok("GET", "/one")).days.map((d) => d.id)).toEqual(["d1", "d2"])
  // One that another device added stays, at the end.
  await ok("POST", "/one/days", { id: "d3", name: "Third", date: "" }, 201)
  expect(await ok("PUT", "/one/days", { dayIds: ["d2", "d1"] })).toEqual({ dayIds: ["d2", "d1", "d3"] })
  await ok("POST", "/one/days", { id: "d4", name: "Fourth", date: "" }, 201)
  expect((await ok("GET", "/one")).days.map((d) => d.id)).toEqual(["d2", "d1", "d3", "d4"])
  const ids = trip().categories.map((c) => c.id).toReversed()
  expect(await ok("PUT", "/one/categories", { categoryIds: ids })).toEqual({ categoryIds: ids })
  expect((await ok("GET", "/one")).categories.map((c) => c.id)).toEqual(ids)
})

test("a place only goes for another one if that one is there", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  await refused(404, "DELETE", "/one/places/a?instead=nope")
  await refused(404, "DELETE", "/one/places/a?instead=a%20b")
  expect((await ok("GET", "/one")).places.map((p) => p.id)).toContain("a")
  for (let i = 0; i < 2; i++) await ok("DELETE", "/one/places/a?instead=b", undefined, 204)
  expect((await ok("GET", "/one")).places.map((p) => p.id)).not.toContain("a")
})

test("stops and routes", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  await ok("DELETE", "/one/days/d2/stops/a", undefined, 204)
  for (let i = 0; i < 2; i++) expect(await ok("PUT", "/one/days/d2/stops/a")).toMatchObject({ placeIds: ["b", "c", "a"] })
  expect(await ok("PUT", "/one/days/d2/stops", { placeIds: ["a", "b", "a"] })).toMatchObject({ placeIds: ["a", "b", "c"], legs: trip().days[0].legs })
  const route = { placeIds: ["c", "a", "b"], legs: [leg("c", "a")] }
  for (let i = 0; i < 2; i++) expect(await ok("PUT", "/one/days/d2/route", route)).toEqual({ id: "d2", name: "Second", date: "", ...route })
  await refused(400, "PUT", "/one/days/d2/route", { placeIds: ["c"], legs: [leg("c", "nope")] })
  await refused(400, "PUT", "/one/days/d2/stops", { placeIds: ["nope"] })
  await refused(404, "PUT", "/one/days/d2/stops/nope")
  await refused(404, "PUT", "/one/days/nope/stops/a")
  await refused(404, "PUT", "/one/days/nope/stops", { placeIds: [] })
  expect(await ok("PUT", "/one/days/d2/route", { placeIds: [], legs: [] })).toEqual({ id: "d2", name: "Second", date: "", placeIds: ["c", "a", "b"] })
})

test("putting a category's places in another order moves nothing else", async () => {
  await ok("POST", "", { id: "one", name: null }, 201)
  for (const [id, categoryId] of [["a", "eat"], ["x", "stays"], ["b", "eat"], ["c", "eat"]]) await ok("POST", "/one/places", { place: { ...place(id), categoryId } }, 201)
  const order = async () => (await ok<FullItinerary>("GET", "/one")).places.map((p) => p.id).join("")
  for (let i = 0; i < 2; i++) expect(await ok("PUT", "/one/categories/eat/places", { placeIds: ["c", "a", "b"] })).toEqual({ placeIds: ["c", "a", "b"] })
  expect(await order()).toBe("cxab")
  // Another device added b, moved x here and deleted "gone" meanwhile.
  await ok("PUT", "/one/categories/eat/places", { placeIds: ["a", "x", "gone", "c"] })
  expect(await order()).toBe("axcb")
  await refused(404, "PUT", "/one/categories/nope/places", { placeIds: [] })
})

test("every change moves updatedAt; requests that change nothing don't", async () => {
  let { updatedAt } = await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  const steps: [boolean, string, string, unknown?][] = [
    [true, "PATCH", "", { name: "X" }],
    [true, "PATCH", "", { display: { view: "stay" } }],
    [true, "PATCH", "", { budget: { amount: 1, currency: "USD" } }],
    [true, "PATCH", "", { budget: null }],
    [false, "PATCH", "", {}],
    [true, "POST", "/categories", { id: "m", name: "M", color: "#000000" }],
    [false, "POST", "/categories", { id: "m", name: "M", color: "#000000" }],
    [true, "PATCH", "/categories/m", { name: "N" }],
    [true, "DELETE", "/categories/m"],
    [false, "DELETE", "/categories/m"],
    [true, "POST", "/places", { place: place("x") }],
    [true, "PATCH", "/places/x", { name: "Y" }],
    [true, "PUT", "/days/d1/stops/x"],
    [false, "PUT", "/days/d1/stops/x"],
    [true, "PUT", "/days/d1/stops", { placeIds: ["x", "a"] }],
    [true, "PUT", "/days/d1/route", { placeIds: ["a", "x"], legs: [leg("a", "x")] }],
    [true, "DELETE", "/days/d1/stops/x"],
    [true, "DELETE", "/places/x"],
    [true, "POST", "/days", { id: "d3", name: "D", date: "" }],
    [true, "PATCH", "/days/d3", { name: "E" }],
    [true, "DELETE", "/days/d3"],
    [true, "PUT", "/trip", trip()],
  ]
  for (const [moves, method, url, body] of steps) {
    expect((await call(method, `/one${url}`, body)).status).toBeLessThan(300)
    const next = (await ok("GET", "/one")).updatedAt
    expect(next > updatedAt, `${method} ${url}`).toBe(moves)
    updatedAt = next
  }
})

test("limits, and a trip as big as they allow", async () => {
  const places = Array.from({ length: LIMITS.places }, (_, i) => place(`p${i}`))
  const ids = places.slice(0, LIMITS.stops).map((p) => p.id)
  const days = Array.from({ length: LIMITS.days }, (_, i) => ({ id: `d${i}`, name: "Day", date: "", placeIds: i < 100 ? ids : [] }))
  const legs = ids.slice(1).map((id, i) => leg(ids[i], id) as never)
  const big: Trip = { ...trip(), places, days: days.map((d, i) => (i < 20 ? { ...d, legs } : d)) }
  expect(inside(await ok("POST", "", { id: "big", name: null, trip: big }, 201))).toEqual(big)
  await refused(422, "POST", "/big/places", { place: place("more") })
  await refused(422, "POST", "/big/days", { id: "more", name: "More", date: "" })
  await refused(422, "PUT", "/big/days/d0/stops/p500")
  await ok("PUT", "/big/days/d0/stops/p0")
  await ok("POST", "/big/places", { place: places[0] })
  await db.insert(schema.itinerary).values(Array.from({ length: LIMITS.itineraries - 1 }, (_, i) => ({ id: `i${i}`, userId: "ann", display })))
  await refused(422, "POST", "", { id: "more", name: null })
  await ok("POST", "", { id: "big", name: null })
})

test("values Postgres can't hold never reach it", async () => {
  await ok("POST", "", { id: "one", name: null, trip: trip() }, 201)
  for (const id of ["%00", "a%20b", "x".repeat(101), "%F0%9F"]) {
    await refused(404, "GET", `/${id}`)
    await refused(404, "DELETE", `/one/places/${id}`)
  }
  await refused(400, "POST", "/one/days", { id: "d0", name: "D", date: "0000-01-01" })
  await refused(400, "POST", "/one/places", { place: place("x", { createdAt: 8.64e15 }) })
  const last = place("x", { createdAt: 253_402_300_799_999, name: "half \ud83d" })
  expect(await ok("POST", "/one/places", { place: last }, 201)).toEqual({ ...last, name: "half \ufffd" })
  const route = { placeIds: ["a", "b"], legs: [{ ...leg("a", "b"), steps: [{ mode: "bus", minutes: 1, line: "half \ud83d" }] }] }
  await ok("PUT", "/one/days/d1/route", route)
})
