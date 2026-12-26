import { beforeEach, expect, test, vi } from "vitest"
import { FIRST_CATEGORIES, FIRST_DISPLAY, type Day, type FullItinerary, type Place } from "../shared/api.js"

// The browser's code has its own TypeScript settings, so it's loaded without its types here.
const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)

const open = vi.hoisted(() => ({ trip: null as unknown }))
vi.mock("../src/lib/library", async () => {
  const { applyChange } = (await import(/* @vite-ignore */ `../src/lib/${"itinerary"}.ts`)) as { applyChange: (trip: unknown, change: object) => unknown }
  const change = (method: string, path: string, body?: unknown) => void (open.trip = applyChange(open.trip, { method, path: `/itineraries/trip${path}`, body }))
  return { change, getTrip: () => open.trip, setDisplay: (display: object) => change("PATCH", "", { display }), useData: () => null, getSettings: () => null }
})
const trip = () => open.trip as FullItinerary

type Spot = { id: string; name: string; lat: number; lng: number; kind: string }
type Builder = { put(stop: object, index: number): void; finish(): { id: string }[] }
type SkyTrip = {
  addToTrip(add: object, suggested: Spot[], signal: AbortSignal): Promise<{ names: string[]; missing: string[] }>
  buildTrip(plan: object, signal: AbortSignal, onChange: (building: object) => void): Builder
  buildMore(plan: object, signal: AbortSignal, onChange: (building: object) => void, isRouting: () => boolean): Builder
  stopFinder(find: (spot: Spot) => Promise<Spot | string>, onFound: (stop: { spot: Spot }, index: number) => void, anySpare?: () => boolean): { add(stop: object): void; finish(): Promise<string[]> }
  routeDays(days: { id: string }[], signal: AbortSignal): Promise<boolean>
  daysFor(days: object[], count: number, start: string): object[]
  withPrices(found: object[], earlier: object[]): { id: string; hotel?: object }[]
}
let sky: SkyTrip
const spot = (name: string, kind = "sight", lat = 34 + name.length / 50) => ({ id: `s-${name}`, name, kind, address: "", lat, lng: 135, localName: "", said: "", source: null, mustBook: kind === "food", resolve: async () => ({ name, address: "Osaka", lat, lng: 135 }) })
const day = (id: string, date = "", placeIds: string[] = []): Day => ({ id, name: id, date, placeIds })
const castle: Place = { id: "castle", name: "Osaka Castle", address: "", lat: 34.687, lng: 135.526, categoryId: "destinations", createdAt: 1 }
const signal = new AbortController().signal
const namesOn = (d: Day) => d.placeIds.map((id) => trip().places.find((p) => p.id === id)!.name)

beforeEach(async () => {
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => node, createTextNode: () => node, addEventListener: () => {} })
  open.trip = { id: "trip", name: null, createdAt: "", updatedAt: "", maps: "google", ratings: true, categories: FIRST_CATEGORIES, places: [castle], days: [], display: FIRST_DISPLAY }
  sky = (await load("sky-trip")) as SkyTrip
})

test("adds what was suggested to its usual category, and makes the day it goes on", async () => {
  const { names, missing } = await sky.addToTrip({ places: [{ name: "shinsekai", day: 2 }, { name: "Nowhere", day: null }], category: "" }, [spot("Shinsekai"), spot("Ramen Yashichi", "food")], signal)
  expect([names, missing]).toEqual([["Shinsekai"], ["Nowhere"]])
  expect(trip().places.at(-1)).toMatchObject({ name: "Shinsekai", address: "Osaka", categoryId: "destinations" })
  expect(trip().days.map(namesOn)).toEqual([[], ["Shinsekai"]])
  expect(trip().display.collapsedCategories).not.toContain("destinations")
})

test("a place that's there already isn't added twice, only put on the day", async () => {
  await sky.addToTrip({ places: [{ name: "Osaka Castle", day: 1 }], category: "" }, [], signal)
  expect(trip().places).toHaveLength(1)
  expect(trip().days.map(namesOn)).toEqual([["Osaka Castle"]])
})

test("a category they name is made, and one to book ahead is flagged", async () => {
  await sky.addToTrip({ places: [{ name: "A shop", day: null }], category: "Ramen" }, [spot("A shop", "food")], signal)
  expect(trip().categories.at(-1)!.name).toBe("Ramen")
  expect(trip().places.at(-1)).toMatchObject({ categoryId: trip().categories.at(-1)!.id, booking: "needed" })
})

const plan = { type: "trip", name: "2 days in Osaka", days: 2, start: "" }
const stops = [
  { spot: { ...spot("Osaka Castle"), lat: castle.lat, lng: castle.lng }, day: 1, meal: null, after: "" },
  { spot: spot("Kuromon", "food"), day: 1, meal: "lunch", after: "" },
  { spot: spot("Shinsekai"), day: 2, meal: null, after: "" },
]

test("a whole trip fills up its own category one by one, and ends up in Sky's order", () => {
  open.trip = { ...trip(), days: [day("first")] }
  const shown: object[] = []
  const builder = sky.buildTrip(plan, signal, (b) => shown.push(b))
  // The sidebar shows it right away, but nothing is saved until something was found.
  expect(shown).toMatchObject([{ categoryId: null, name: "2 days in Osaka" }])
  expect(trip().categories).toEqual(FIRST_CATEGORIES)
  builder.put(stops[2]!, 2)
  const own = trip().categories.at(-1)!
  expect(shown.at(-1)).toMatchObject({ categoryId: own.id })
  expect(trip().display).toMatchObject({ view: "places", collapsedCategories: FIRST_DISPLAY.collapsedCategories })
  expect(trip().places.at(-1)!.name).toBe("Shinsekai")
  builder.put(stops[1]!, 1)
  builder.put(stops[0]!, 0)
  expect(builder.finish().map((d) => d.id)).toEqual(trip().days.map((d) => d.id))
  expect(trip().days.map(namesOn)).toEqual([["Osaka Castle", "Kuromon"], ["Shinsekai"]])
  expect(trip().places.map((p) => p.name)).toEqual(["Osaka Castle", "Kuromon", "Shinsekai"])
  expect(trip().places.find((p) => p.name === "Kuromon")).toMatchObject({ meal: "lunch", booking: "needed", categoryId: own.id })
})

test("something new goes with the rest of the plan, at its point in the day", () => {
  const builder = sky.buildTrip(plan, signal, () => {})
  stops.forEach(builder.put)
  builder.finish()
  const own = trip().categories.at(-1)!
  const more = { type: "more", kind: "food", count: 1, day: 1, category: "" }
  const shown: object[] = []
  const adding = sky.buildMore(more, signal, (b) => shown.push(b), () => true)
  expect(shown).toMatchObject([{ categoryId: own.id, dayId: trip().days[0]!.id }])
  adding.put({ spot: spot("Fancy", "food"), day: 1, meal: "dinner", after: "Osaka Castle" }, 0)
  expect(trip().days.map(namesOn)).toEqual([["Osaka Castle", "Fancy", "Kuromon"], ["Shinsekai"]])
  expect(trip().places.at(-1)).toMatchObject({ name: "Fancy", categoryId: own.id, meal: "dinner" })
  expect(trip().categories).toHaveLength(4)
  expect(adding.finish()).toMatchObject([{ id: trip().days[0]!.id }])
})

test("a new category they name is only made once something is found for it", () => {
  const shown: object[] = []
  const adding = sky.buildMore({ type: "more", kind: "food", count: 1, day: null, category: "Ramen" }, signal, (b) => shown.push(b), () => false)
  expect(shown).toMatchObject([{ categoryId: null, name: "Ramen" }])
  expect(trip().categories).toEqual(FIRST_CATEGORIES)
  adding.put({ spot: spot("Fancy", "food"), day: null, meal: null, after: "" }, 0)
  expect(trip().categories.at(-1)!.name).toBe("Ramen")
})

test("without a plan of Sky's, it goes to the usual category", () => {
  open.trip = { ...trip(), days: [day("first", "", ["castle"])] }
  const adding = sky.buildMore({ type: "more", kind: "food", count: 1, day: 1, category: "" }, signal, () => {}, () => false)
  adding.put({ spot: spot("Fancy", "food"), day: 1, meal: "dinner", after: "" }, 0)
  expect(trip().places.at(-1)).toMatchObject({ categoryId: "eat" })
  expect(trip().days.map(namesOn)).toEqual([["Osaka Castle", "Fancy"]])
  adding.put({ spot: spot("Early eggs", "food"), day: 1, meal: "breakfast", after: "" }, 1)
  expect(trip().days.map(namesOn)).toEqual([["Early eggs", "Osaka Castle", "Fancy"]])
  // They never asked for routes on that day, so its order is left alone.
  expect(adding.finish()).toEqual([])
})

const wanted = (name: string, day: number, meal: string | null, spare = false) => ({ spot: spot(name), day, meal, spare, instead: "", after: "" })

test("a spare for the same meal of the same day steps in for a place that isn't on the map", async () => {
  const found: string[] = []
  const finder = sky.stopFinder(async (s) => (s.name.startsWith("Gone") ? "missing" : s), (s) => found.push(s.spot.name))
  for (const s of [wanted("Castle", 1, null), wanted("Gone lunch", 1, "lunch"), wanted("Gone sight", 2, null), wanted("Other lunch", 2, "lunch", true)]) finder.add(s)
  await new Promise((r) => setTimeout(r, 5))
  // Its spares only come in after it turned out not to be there.
  for (const s of [wanted("Gone too", 1, "lunch", true), wanted("Good lunch", 1, "lunch", true)]) finder.add(s)
  expect(await finder.finish()).toEqual(["Gone sight"])
  expect(found).toEqual(["Castle", "Good lunch"])
})

test("a spare only steps in for what it was picked for", async () => {
  const found: string[] = []
  const finder = sky.stopFinder(async (s) => (s.name.startsWith("Gone") ? "missing" : s), (s) => found.push(s.spot.name))
  for (const s of [wanted("Tai Kwun", 1, null), wanted("Gone Club", 1, null), wanted("Gone Trail", 1, null)]) finder.add(s)
  for (const [name, instead] of [["A Park", "Tai Kwun"], ["Another Club", "Gone Club"], ["Any Sight", ""]]) finder.add({ ...wanted(name!, 1, null, true), instead })
  expect(await finder.finish()).toEqual(["Gone Trail"])
  expect(found).toEqual(["Tai Kwun", "Another Club"])
})

test("the way round leaves the day in Sky's order, however far that is", async () => {
  // Without an answer it goes by distance, and the club is right next to the brunch.
  vi.stubGlobal("fetch", async () => new Response("", { status: 500 }))
  const at = (name: string, lng: number, meal: string | null) => ({ spot: { ...spot(name, meal ? "food" : "sight"), lat: 22.28, lng }, day: 1, meal, after: "" })
  const builder = sky.buildTrip({ ...plan, days: 1 }, signal, () => {})
  const names = ["Brunch", "Trail", "Dinner", "Club"]
  ;[at("Brunch", 114.15, "lunch"), at("Trail", 114.158, null), at("Dinner", 114.154, "dinner"), at("Club", 114.1505, null)].forEach((s, i) => builder.put(s, i))
  expect(await sky.routeDays(builder.finish(), signal)).toBe(true)
  const [first] = trip().days
  expect(namesOn(first!)).toEqual(names)
  expect(first!.legs).toHaveLength(3)
})

test("for one thing to add, any spare will do", async () => {
  const found: string[] = []
  const finder = sky.stopFinder(async (s) => (s.name.startsWith("Gone") ? "missing" : s), (s) => found.push(s.spot.name), () => true)
  for (const s of [wanted("Gone", 1, "dinner"), wanted("Other", 1, "lunch", true)]) finder.add(s)
  expect(await finder.finish()).toEqual([])
  expect(found).toEqual(["Other"])
})

test("places pop in one by one, in order, without waiting for all of them", async () => {
  const found: string[] = []
  const done = new Map<string, () => void>()
  const finder = sky.stopFinder((s) => new Promise((resolve) => done.set(s.name, () => resolve(s))), (s) => found.push(s.spot.name))
  const tick = () => new Promise((r) => setTimeout(r, 0))
  for (const name of ["One", "Two", "Three"]) finder.add(wanted(name, 1, null))
  done.get("Two")!()
  await tick()
  expect(found).toEqual([])
  done.get("One")!()
  await tick()
  expect(found).toEqual(["One", "Two"])
  done.get("Three")!()
  expect(await finder.finish()).toEqual([])
  expect(found).toEqual(["One", "Two", "Three"])
})

test("nothing is saved once it was stopped, or when another trip is open", () => {
  const ctrl = new AbortController()
  const builder = sky.buildTrip(plan, ctrl.signal, () => {})
  open.trip = { ...trip(), id: "other" }
  expect(() => builder.put(stops[0]!, 0)).toThrow()
  open.trip = { ...trip(), id: "trip" }
  ctrl.abort()
  expect(() => builder.put(stops[0]!, 0)).toThrow()
  expect(trip().categories).toEqual(FIRST_CATEGORIES)
})

test("fills empty days first, and goes on from the last date", () => {
  expect(sky.daysFor([day("a", "2027-04-06", ["x"]), day("b", "2027-04-07")], 2, "")).toEqual([{ id: "b" }, { date: "2027-04-08" }])
  expect(sky.daysFor([day("a", "2027-04-06", ["x"]), day("b", "2027-04-07")], 2, "2027-04-06")).toEqual([{ date: "2027-04-06" }, { id: "b" }])
  expect(sky.daysFor([], 2, "")).toEqual([{ date: "" }, { date: "" }])
})

test("the old place stays when the new one isn't on the map, and goes when it is", async () => {
  open.trip = { ...trip(), days: [day("first", "", ["castle"])] }
  const swap = async (name: string) => {
    const builder = sky.buildMore({ type: "more", kind: "sight", count: 1, day: null, category: "" }, signal, () => {}, () => false)
    const finder = sky.stopFinder(async (s) => (s.name.startsWith("Gone") ? "missing" : s), builder.put, () => true)
    finder.add({ ...wanted(name, 1, null), replaces: "castle", cost: { amount: 800, currency: "JPY", estimate: true } })
    return finder.finish()
  }
  expect(await swap("Gone Garden")).toEqual(["Gone Garden"])
  expect(trip().days.map(namesOn)).toEqual([["Osaka Castle"]])
  expect(await swap("Garden")).toEqual([])
  expect(trip().days.map(namesOn)).toEqual([["Garden"]])
  expect(trip().places).toMatchObject([{ name: "Garden", cost: { amount: 800 } }])
})

test("a hotel that's looked up again keeps the price it was shown with", () => {
  const hotel = { total: 230 }
  const shown = { ...spot("APA Hotel Namba", "stay"), id: "shown", hotel }
  const [same, elsewhere, other] = sky.withPrices([{ ...spot("APA Hotel Namba", "stay"), id: "again" }, spot("APA Hotel Namba", "stay", 35), spot("Dotonbori Hotel", "stay", shown.lat)], [shown])
  expect(same).toMatchObject({ id: "again", hotel })
  expect(elsewhere!.hotel).toBeUndefined()
  expect(other!.hotel).toBeUndefined()
})
