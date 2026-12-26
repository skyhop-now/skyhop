/** The order in which the browser carries out what an answer changes, and what's sent along with the next question. */
import { beforeEach, expect, test, vi } from "vitest"
import { AskSky, FIRST_CATEGORIES, FIRST_DISPLAY, type Day, type FullItinerary, type Place, type SkyEdit, type SkyHotel } from "../shared/api.js"

// The browser's code has its own TypeScript settings, so it's loaded without its types here.
const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)

const open = vi.hoisted(() => ({ trip: null as unknown }))
vi.mock("../src/lib/library", async () => {
  const { applyChange } = (await import(/* @vite-ignore */ `../src/lib/${"itinerary"}.ts`)) as { applyChange: (trip: unknown, change: object) => unknown }
  const change = (method: string, path: string, body?: unknown) => void (open.trip = applyChange(open.trip, { method, path: `/itineraries/trip${path}`, body }))
  return { change, getTrip: () => open.trip, setDisplay: (display: object) => change("PATCH", "", { display }), renameItinerary: (name: string) => change("PATCH", "", { name }), useData: () => null, getSettings: () => null, getAccess: () => null }
})
vi.mock("../src/lib/hotels", () => ({ loadFilters: () => ({}) }))
const trip = () => open.trip as FullItinerary

type Spot = { id: string; name: string; lat: number; lng: number }
type Changes = {
  start(plan: object): Promise<void>
  stop(stop: object): void
  add(add: object): Promise<void>
  edit(edits: SkyEdit[]): Promise<void>
  hotel(event: { hotels: SkyHotel[]; put: { dayIds: string[]; replaces: string | null } | null }): Promise<void>
  settle(): Promise<void>
  rescue(): Promise<void>
  kept(): string[]
}
let changes: Changes
let startUndo: () => { undo(): boolean; hasChanges(): boolean }
let sky: { tripOf(trip: object): object; earlierOf(turns: object[]): { answer: string; spots: string[] }[] }
/** Lets a lookup end, by name: with where it is, or without. */
const ends = new Map<string, (found: boolean) => void>()
let log: string[]

const place = (id: string): Place => ({ id, name: id, address: "", lat: 34 + id.length / 10, lng: 135, categoryId: "destinations", createdAt: 1 })
const day = (id: string, placeIds: string[]): Day => ({ id, name: id, date: "", placeIds })
const stop = (name: string, more: object = {}) => ({ spot: { name, kind: "sight" }, day: 1, meal: null, after: "", spare: false, instead: "", replaces: null, ...more })
const more = { type: "more", area: {}, count: 1, kind: "sight", day: 1, category: "" }
const swap: SkyEdit = { op: "swapDays", dayId: "one", withDayId: "two" }
const hotel: SkyHotel = { name: "Hotel New", address: "Osaka", lat: 34.7, lng: 135.5, night: 100, total: 200, nights: 2, currency: "USD", site: "A site", url: "https://www.trivago.com/x", checkIn: "2027-01-01", checkOut: "2027-01-03" }
const on = (i: number) => trip().days[i]!.placeIds.map((id) => trip().places.find((p) => p.id === id)!.name)
const soon = () => new Promise((resolve) => setTimeout(resolve, 5))

beforeEach(async () => {
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => node, createTextNode: () => node, addEventListener: () => {} })
  open.trip = { id: "trip", name: "Osaka", createdAt: "", updatedAt: "", maps: "google", ratings: true, categories: FIRST_CATEGORIES, places: [place("castle"), place("aquarium")], days: [day("one", ["castle"]), day("two", ["aquarium"])], display: FIRST_DISPLAY }
  sky = (await load("sky")) as typeof sky
  ;({ startUndo } = (await load("sky-edit")) as { startUndo: typeof startUndo })
  const { skyChanges } = (await load("sky-changes")) as { skyChanges: (options: object) => Changes }
  ends.clear()
  log = []
  changes = skyChanges({
    signal: new AbortController().signal,
    find: ({ name }: Spot) =>
      new Promise((resolve) => ends.set(name, (found) => resolve(found ? { id: name, name, address: "", lat: 35 + name.length / 10, lng: 136, kind: "sight", resolve: async () => ({}) } : "missing"))),
    onStop: (spot: Spot) => log.push(spot.name),
    onBuilding: () => {},
    onPlanned: (_: object, placed: number, missing: string[]) => log.push(`${placed} in, missing ${missing.join()}`),
    addNamed: async () => void log.push(`named, days ${trip().days.length}`),
    onHotel: ({ hotels }: { hotels: SkyHotel[] }) => log.push(hotels[0]!.name),
    isRouting: () => false,
  })
})

test("an edit waits for the stops that came before it", async () => {
  await changes.start(more)
  changes.stop(stop("Tower"))
  const edited = changes.edit([swap])
  await soon()
  expect(on(0)).toEqual(["castle"])
  ends.get("Tower")!(true)
  await edited
  // The new place went on the first day, and then moved along with it.
  expect([on(0), on(1)]).toEqual([["aquarium"], ["castle", "Tower"]])
  expect(log).toEqual(["Tower", "1 in, missing "])
})

test("an edit also waits for places that Sky named before it", async () => {
  await changes.add({ type: "add", places: [], category: "" })
  expect(log).toEqual([])
  await changes.edit([{ op: "removeDay", dayId: "one" }])
  expect(log).toEqual(["named, days 2"])
  expect(trip().days.map((d) => d.id)).toEqual(["two"])
})

test("the old place only goes once the new one is found, and otherwise it's said that it stayed", async () => {
  await changes.start(more)
  changes.stop(stop("Tower", { replaces: "castle" }))
  changes.stop(stop("Nowhere", { replaces: "aquarium", day: 2 }))
  await soon()
  expect(trip().places).toHaveLength(2)
  ends.get("Tower")!(true)
  ends.get("Nowhere")!(false)
  await changes.settle()
  expect([on(0), on(1)]).toEqual([["Tower"], ["aquarium"]])
  expect(changes.kept()).toEqual(["aquarium"])
})

test("a hotel is only put in the trip when that was asked for, and all of an answer is undone at once", async () => {
  const undo = startUndo()
  await changes.hotel({ hotels: [hotel], put: null })
  expect(undo.hasChanges()).toBe(false)
  expect(log).toEqual([])
  await changes.hotel({ hotels: [hotel], put: { dayIds: ["one"], replaces: null } })
  expect(log).toEqual(["Hotel New"])
  await changes.edit([swap])
  expect(on(1)).toEqual(["castle", "Hotel New"])
  expect(trip().places.at(-1)!.cost).toEqual({ amount: 200, currency: "USD", estimate: false })
  expect(undo.undo()).toBe(true)
  expect([on(0), on(1), trip().places.length]).toEqual([["castle"], ["aquarium"], 2])
})

test("a hotel that comes before the stops of a plan waits for them, also when the answer breaks off", async () => {
  await changes.start(more)
  await changes.hotel({ hotels: [hotel], put: { dayIds: ["one"], replaces: null } })
  changes.stop(stop("Tower"))
  await soon()
  expect(on(0)).toEqual(["castle"])
  const rescued = changes.rescue()
  ends.get("Tower")!(true)
  await rescued
  expect(on(0)).toEqual(["castle", "Tower", "Hotel New"])
})

test("what came through before an answer broke off still goes in", async () => {
  await changes.start(more)
  changes.stop(stop("Tower"))
  const rescued = changes.rescue()
  ends.get("Tower")!(true)
  await rescued
  expect(on(0)).toEqual(["castle", "Tower"])
})

test("places they named go in too when an answer breaks off, and a stop on its way to a new day is never lost", async () => {
  await changes.edit([{ op: "addDay", id: "new", name: "New", date: "" }, { op: "moveStop", placeId: "castle", fromDayId: "one", toDayId: "new", afterId: null, first: false }])
  await changes.add({ type: "add", places: [], category: "" })
  await changes.start(more)
  await changes.rescue()
  expect([on(0), on(2)]).toEqual([[], ["castle"]])
  expect(log).toEqual(["named, days 3"])
})

test("spots are ticked while they're in the trip", async () => {
  const { ticked } = (await load("sky-trip")) as { ticked: (turns: object[], before: Place[], now: Place[], put?: string[]) => { spots: { added?: boolean }[] }[] }
  const [castle, other] = [place("castle"), place("aquarium")]
  const spots = (added?: boolean) => [{ spots: [{ ...castle, id: "spot", added }] }]
  const isTicked = (turns: { spots: { added?: boolean }[] }[]) => !!turns[0]!.spots[0]!.added
  // Sky removed it, and Undo brought it back.
  expect(isTicked(ticked(spots(true), [castle, other], [other]))).toBe(false)
  expect(isTicked(ticked(spots(), [other], [castle, other]))).toBe(true)
  // Undo only took it off a day, so it's still saved.
  expect(isTicked(ticked(spots(true), [castle], [castle], ["spot"]))).toBe(true)
  expect(isTicked(ticked(spots(true), [castle], [], ["spot"]))).toBe(false)
  // Saved under a name of their own.
  expect(isTicked(ticked(spots(true), [other], [other]))).toBe(true)
})

test("the trip goes along with its ids, and only the start of long notes", () => {
  const { places, days, categories } = trip()
  const long = { ...places[0], notes: "n".repeat(299) + "🗼🗼", booking: "needed", cost: { amount: 10, currency: "EUR", estimate: true } }
  const sent = sky.tripOf({ name: "Osaka", places: [long, places[1]], days: [{ ...days[0], placeIds: ["castle", "gone"] }], categories, budget: { amount: 500, currency: "EUR" } })
  const asked = AskSky.parse({ question: "Hi", language: "en", trip: sent, stay: { currency: "EUR", adults: 2, rooms: 1, country: "ES" } })
  expect(asked.trip.places[0]).toMatchObject({ id: "castle", categoryId: "destinations", booking: "needed", cost: long.cost })
  expect(asked.trip.places[0]!.notes).toHaveLength(300)
  expect(asked.trip.days[0]).toMatchObject({ id: "one", stops: ["castle"], stopIds: ["castle"] })
  expect(asked.trip.categories?.[0]).toEqual({ id: FIRST_CATEGORIES[0].id, name: FIRST_CATEGORIES[0].name })
  expect(asked.trip.budget).toEqual({ amount: 500, currency: "EUR" })
})

test("later questions know that changes were taken back, and what a hotel costs today", () => {
  const turn = { question: "q", saw: "", answer: "Swapped.", spots: [], missing: [] }
  const priced = (at: number) => [{ name: "Hotel New", said: "", hotel: { ...hotel, at } }]
  const [plain, undone, today, stale] = sky.earlierOf([turn, { ...turn, undone: true }, { ...turn, spots: priced(Date.now()) }, { ...turn, spots: priced(1) }])
  expect(plain!.answer).toBe("Swapped.")
  expect(undone!.answer).toMatch(/took back.*\nSwapped\.$/)
  expect(today!.spots).toEqual(["Hotel New: 100 USD a night, 200 in all, 2027-01-01 to 2027-01-03"])
  expect(stale!.spots).toEqual(["Hotel New"])
})
