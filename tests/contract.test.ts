/** What holds for every endpoint: who may use it, what it refuses, its limits, odd text, overlapping requests, and the tables. */
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { ne, sql } from "drizzle-orm"
import { beforeAll, beforeEach, describe, expect, test } from "vitest"
import { FIRST_DISPLAY, LIMITS, SkyEvent, type Trip } from "../shared/api.js"
import * as schema from "../server/db/schema.js"
import {
  aCategory, aDay, aLeg, aPlace, browser, contents, dayOf, fullTrip, getMe, gone, list, makeApp, newItinerary, ok, ORIGIN, PASSWORD, PNG, read, refused, signUp,
  uid, type Person, type TestApp,
} from "./helpers.js"

let t: TestApp
let owner: Person
let stranger: Person
beforeAll(async () => {
  t = await makeApp()
  owner = await signUp(t)
  stranger = await signUp(t)
  // So that each has an open one, and another to fall back to.
  for (const who of [owner, stranger]) for (let i = 0; i < 2; i++) await newItinerary(who)
})

type Call = [method: string, url: string, body?: unknown]

/** Every endpoint inside an itinerary, with a body that would work. */
const inside = (id: string): Call[] => [
  ["GET", `/itineraries/${id}`],
  ["PATCH", `/itineraries/${id}`, { name: "Taken" }],
  ["PUT", `/itineraries/${id}/trip`, fullTrip()],
  ["DELETE", `/itineraries/${id}`],
  ["GET", `/itineraries/${id}/version`],
  ["GET", `/itineraries/${id}/live`],
  ["POST", `/itineraries/${id}/here`],
  ["DELETE", `/itineraries/${id}/people`],
  ["POST", `/itineraries/${id}/categories`, aCategory()],
  ["PATCH", `/itineraries/${id}/categories/stays`, { name: "Taken" }],
  ["DELETE", `/itineraries/${id}/categories/stays`],
  ["PUT", `/itineraries/${id}/categories`, { categoryIds: [] }],
  ["PUT", `/itineraries/${id}/categories/stays/places`, { placeIds: [] }],
  ["POST", `/itineraries/${id}/places`, { place: aPlace() }],
  ["PATCH", `/itineraries/${id}/places/z-temple`, { name: "Taken" }],
  ["DELETE", `/itineraries/${id}/places/z-temple`],
  ["POST", `/itineraries/${id}/days`, aDay()],
  ["PUT", `/itineraries/${id}/days`, { dayIds: [] }],
  ["PATCH", `/itineraries/${id}/days/d9`, { name: "Taken" }],
  ["DELETE", `/itineraries/${id}/days/d9`],
  ["PUT", `/itineraries/${id}/days/d9/stops/k-plain`],
  ["DELETE", `/itineraries/${id}/days/d9/stops/z-temple`],
  ["PUT", `/itineraries/${id}/days/d9/stops`, { placeIds: [] }],
  ["PUT", `/itineraries/${id}/days/d9/route`, { placeIds: [], legs: [] }],
]
const outside: Call[] = [
  ["POST", "/payments/checkout", { plan: "plus", every: "month" }],
  ["POST", "/payments/portal"],
  ["POST", "/payments/check"],
  ["GET", "/me"],
  ["PATCH", "/me", { name: "Taken" }],
  ["PATCH", "/me/settings", { sidebarWidth: 300 }],
  ["POST", "/me/confirmation"],
  ["PUT", "/me/avatar", PNG],
  ["GET", "/me/avatar"],
  ["DELETE", "/me/avatar"],
  ["GET", "/itineraries"],
  ["GET", "/invitations"],
  ["GET", "/invitations/live"],
  ["GET", "/avatars/0123456789abcdef"],
  ["POST", "/invitations/find", { email: "a@example.com" }],
  ["POST", "/invitations", { itineraryId: "some-id", email: "a@example.com" }],
  ["POST", "/invitations/some-id/accept"],
  ["DELETE", "/invitations/some-id"],
  ["POST", "/invitations/code", { itineraryId: "some-id" }],
  ["POST", "/invitations/code/join", { code: "ABC234" }],
  ["GET", "/stays?lat=1&lng=1&in=2099-01-01&out=2099-01-02"],
  ["POST", "/itineraries", { id: "new", name: null }],
]
const label = ([method, url]: Call) => `${method} ${url}`

describe("who may use it", () => {
  test.each([...outside, ...inside("some-id")].map((c) => [label(c), c] as const))("signed out: %s", async (_, call) => {
    await refused(browser(t).send(...call), 401)
  })

  test("signed out: looking at a code is allowed, joining is not", async () => {
    expect(await ok(browser(t).post("/invitations/code/look", { code: "ABC234" }))).toEqual({ invitation: null })
    await refused(browser(t).post("/invitations/code/join", { code: "ABC234" }), 401)
  })

  test.each(inside("ID").map((c, i) => [label(c), i] as const))("someone else's: %s", async (_, i) => {
    const { id } = await newItinerary(owner, fullTrip())
    const theirs = await stranger.send(...inside(id)[i])
    const missing = await stranger.send(...inside(uid())[i])
    // Nothing gives away that it exists.
    expect([theirs.status, await theirs.clone().text()]).toEqual([missing.status, await missing.text()])
    // Deleting something that isn't there is fine, and changes nothing.
    if (inside(id)[i][0] === "DELETE" && inside(id)[i][1] === `/itineraries/${id}`) expect(await ok(theirs)).toEqual({ currentId: (await list(stranger)).currentId })
    else await refused(theirs, 404)
    expect(contents(await read(owner, id))).toEqual(fullTrip())
    expect((await read(owner, id)).name).toBe("Trip")
  })

  test("someone else's itinerary can't be opened, listed or taken over by its id", async () => {
    const { id } = await newItinerary(owner, fullTrip())
    const before = (await getMe(stranger)).settings.currentItineraryId
    await refused(stranger.patch("/me/settings", { currentItineraryId: id }), 404)
    await refused(stranger.patch("/me/settings", { currentItineraryId: uid(), sidebarWidth: 999 }), 404)
    expect((await getMe(stranger)).settings).toMatchObject({ currentItineraryId: before, sidebarWidth: null })
    await refused(stranger.post("/itineraries", { id, name: "Mine now", trip: fullTrip() }), 404, 409)
    expect((await list(stranger)).itineraries.map((i) => i.id)).not.toContain(id)
    expect((await getMe(stranger)).settings.currentItineraryId).toBe(before)
    expect(await read(owner, id)).toMatchObject({ name: "Trip" })
  })

  test("changes from another site are refused, whoever is signed in", async () => {
    const { id } = await newItinerary(owner, fullTrip())
    for (const [method, url, body] of [...outside, ...inside(id)]) {
      if (method === "GET") continue
      await refused(owner.send(method, url, body, { Origin: "https://evil.example" }), 403)
    }
    // A form can send this without asking the browser first.
    await refused(owner.send("POST", "/itineraries", JSON.stringify({ id: uid(), name: "x" }), { Origin: "null", "Content-Type": "text/plain" }), 403)
    expect(contents(await read(owner, id))).toEqual(fullTrip())
    await refused(browser(t).send("POST", "/invitations/code/look", { code: "ABC234" }, { Origin: "https://evil.example" }), 403)
    // The same site is fine.
    expect((await owner.send("GET", "/me", undefined, { Origin: ORIGIN })).status).toBe(200)
  })

  test("nothing private is cached", async () => {
    const { id } = await newItinerary(owner)
    for (const url of ["/me", "/itineraries", `/itineraries/${id}`]) expect((await owner.get(url)).headers.get("cache-control")).toBe("no-store")
  })
})

/** Amounts that make no sense. */
const BAD_MONEY = [{}, 5, "5 USD", { amount: -1, currency: "USD" }, { amount: "5", currency: "USD" }, { amount: null, currency: "USD" }, { amount: 1e13, currency: "USD" }, { amount: 5 }, { amount: 5, currency: "usd" }, { amount: 5, currency: "$" }, { amount: 5, currency: "USDT" }]
const BAD_COSTS = [...BAD_MONEY.map((money) => (typeof money === "object" ? { ...money, estimate: true } : money)), { amount: 5, currency: "USD" }, { amount: 5, currency: "USD", estimate: "yes" }]

describe("what it refuses", () => {
  let id: string
  beforeEach(async () => {
    owner = await signUp(t)
    id = (await newItinerary(owner, fullTrip())).id
  })

  const asked = { name: "Shrine", address: "", lat: 1, lng: 2 }
  const asking = (trip: object) => ({ question: "Where to?", language: "en", trip: { places: [], days: [], ...trip } })
  const STAY = { currency: "USD", adults: 2, rooms: 1, country: "US" }

  /** Endpoints with a body, and bodies that are wrong. */
  const wrong: [method: string, url: string, bodies: unknown[]][] = [
    ["PATCH", "/me", [{}, { name: "" }, { name: "   " }, { name: "x".repeat(101) }, { name: "a\0b" }, { name: 1 }]],
    [
      "PATCH",
      "/me/settings",
      [
        { sidebarWidth: 1 }, { sidebarWidth: 300.5 }, { sidebarWidth: "300" }, { routeBikes: "yes" }, { currentItineraryId: "a b" }, { language: "fr" }, { stayFilters: { currency: "USD" } },
        { stayFilters: { currency: "usd", price: [0, 1], rating: 0, stars: [], perks: [], adults: 1, rooms: 1, sort: "best" } },
        { stayFilters: { currency: "USD", price: [0, 1], rating: 0, stars: [], perks: ["a\0"], adults: 1, rooms: 1, sort: "best" } },
      ],
    ],
    ["POST", "/invitations/find", [{}, { email: "" }, { email: "ana" }, { email: "a b@example.com" }, { email: `${"a".repeat(250)}@example.com` }, { email: 1 }]],
    ["POST", "/invitations/code", [{}, { itineraryId: "a/b" }]],
    ["POST", "/invitations/code/look", [{}, { code: "" }, { code: "ABC23" }, { code: "ABC2345" }, { code: "ABC 23" }, { code: 234567 }]],
    ["POST", "/invitations/code/join", [{}, { code: "ABC23" }]],
    ["POST", "/invitations", [{}, { email: "a@example.com" }, { itineraryId: "ok" }, { itineraryId: "a/b", email: "a@example.com" }, { itineraryId: "ok", email: "ana" }]],
    [
      "POST",
      "/itineraries",
      [{}, { name: "x" }, { id: "x" }, { id: "", name: "x" }, { id: "a/b", name: "x" }, { id: "a\0", name: "x" }, { id: "x".repeat(101), name: "x" }, { id: "ok", name: "" }, { id: "ok", name: "x".repeat(61) }, { id: "ok", name: "a\0b" }, { id: "ok", name: "x", trip: {} }, { id: "ok", name: "x", open: "yes" }],
    ],
    ["PATCH", "/itineraries/ID", [{ name: "" }, { name: null }, { name: "\0" }, { display: { view: "nowhere" } }, { display: { categoryFilter: "\0" } }, { display: { collapsedDays: ["a b"] } }, ...BAD_MONEY.map((budget) => ({ budget })), { name: "Fine", budget: { amount: 1 } }]],
    ["POST", "/itineraries/ID/categories", [{}, aCategory({ color: "red" }), aCategory({ color: "#fff" }), aCategory({ name: " " }), aCategory({ name: "a\0" }), aCategory({ id: "../x" })]],
    ["PATCH", "/itineraries/ID/categories/stays", [{ name: "" }, { color: "#12345g" }, { color: null }, { name: "\0" }]],
    [
      "POST",
      "/itineraries/ID/places",
      [
        {}, aPlace(), { place: { ...aPlace(), lat: 90.1 } }, { place: { ...aPlace(), lng: -181 } }, { place: { ...aPlace(), lat: null } }, { place: { ...aPlace(), meal: "brunch" } },
        { place: { ...aPlace(), createdAt: 1.5 } }, { place: { ...aPlace(), createdAt: -1 } }, { place: aPlace({ notes: "a\0b" }) }, { place: aPlace({ name: "\0" }) },
        { place: aPlace({ notes: "x".repeat(20_001) }) }, { place: aPlace(), dayIds: "d9" }, { place: aPlace(), dayIds: [1] },
        ...BAD_COSTS.map((cost) => ({ place: { ...aPlace(), cost } })), { place: { ...aPlace(), cost: null } },
      ],
    ],
    ["PATCH", "/itineraries/ID/places/z-temple", [{ name: null }, { lat: null }, { lat: 91 }, { meal: "" }, { categoryId: null }, { website: "a\0" }, { notes: 1 }, ...BAD_COSTS.map((cost) => ({ cost }))]],
    ["POST", "/itineraries/ID/days", [{}, aDay({ date: "2027-02-29" }), aDay({ date: "2 April" }), aDay({ date: "2027-04-02T00:00:00Z" }), aDay({ name: "" }), aDay({ name: "\0" })]],
    ["PATCH", "/itineraries/ID/days/d9", [{ date: null }, { date: "2027-13-01" }, { name: "" }, { name: "x".repeat(201) }]],
    [
      "POST",
      "/chat",
      [
        {}, asking({ places: [{ ...asked, id: "a b" }] }), asking({ places: [{ ...asked, categoryId: "" }] }), asking({ places: [{ ...asked, booking: "maybe" }] }), asking({ places: [{ ...asked, notes: "x".repeat(LIMITS.askedNotes + 1) }] }),
        ...BAD_COSTS.map((cost) => asking({ places: [{ ...asked, cost }] })), ...BAD_MONEY.map((budget) => asking({ budget })),
        asking({ days: [{ id: "a b", name: "Day 1", date: "", stops: [] }] }), asking({ days: [{ name: "Day 1", date: "", stops: [], stopIds: ["a b"] }] }), asking({ categories: [{ id: "eat" }] }),
        ...[{}, { ...STAY, currency: "usd" }, { ...STAY, adults: 0 }, { ...STAY, rooms: 9 }, { ...STAY, country: "Japan" }].map((stay) => ({ ...asking({}), stay })),
        { ...asking({}), today: "tonight" }, { ...asking({}), today: "2027-02-30" },
      ],
    ],
    ["PUT", "/itineraries/ID/days", [{}, { dayIds: "d9" }, { dayIds: [null] }, { dayIds: ["a b"] }]],
    ["PUT", "/itineraries/ID/categories", [{}, { categoryIds: "stays" }, { categoryIds: [null] }, { categoryIds: ["a b"] }]],
    ["PUT", "/itineraries/ID/days/d9/stops", [{}, { placeIds: "z-temple" }, { placeIds: [null] }, { placeIds: ["a b"] }]],
    [
      "PUT",
      "/itineraries/ID/days/d9/route",
      [
        {}, { placeIds: ["z-temple"] }, { placeIds: [], legs: [{}] },
        { placeIds: ["z-temple", "a-ramen"], legs: [{ ...aLeg("z-temple", "a-ramen"), minutes: -1 }] },
        { placeIds: ["z-temple", "a-ramen"], legs: [{ ...aLeg("z-temple", "a-ramen"), steps: [{ mode: "teleport", minutes: 1 }] }] },
        { placeIds: ["z-temple", "a-ramen"], legs: [{ ...aLeg("z-temple", "a-ramen"), steps: [{ mode: "bus", minutes: 1, line: "\0" }] }] },
      ],
    ],
  ]
  test.each(wrong.map(([m, u, b]) => [`${m} ${u}`, m, u, b] as const))("%s", async (_, method, url, bodies) => {
    const before = await read(owner, id)
    const me = await getMe(owner)
    for (const body of [...bodies, "", "{", "null", "[]", '"text"']) {
      const res = await owner.send(method, url.replace("ID", id), body)
      expect(res.status, `${JSON.stringify(body)?.slice(0, 200)} answered ${await res.clone().text()}`).toBe(400)
      await refused(res, 400)
    }
    expect(await read(owner, id)).toEqual(before)
    expect(await getMe(owner)).toEqual(me)
  })

  test.each([
    ["a place in no category", (x: Trip) => (x.places[0].categoryId = "nope")],
    ["a stop that isn't a place", (x: Trip) => x.days[1].placeIds.push("nope")],
    ["a leg to nowhere", (x: Trip) => (x.days[0].legs![0].toId = "nope")],
    ["two categories with one id", (x: Trip) => x.categories.push({ ...x.categories[0] })],
    ["two places with one id", (x: Trip) => x.places.push({ ...x.places[0] })],
    ["two days with one id", (x: Trip) => x.days.push({ ...x.days[2] })],
    ["a null character deep inside", (x: Trip) => (x.days[0].legs![0].steps[0].from = "a\0b")],
    ["no display", (x: Trip) => delete (x as Partial<Trip>).display],
  ])("a trip with %s", async (_, spoil) => {
    const trip = fullTrip()
    spoil(trip)
    const fresh = uid()
    await refused(owner.post("/itineraries", { id: fresh, name: "Spoiled", trip }), 400)
    await refused(owner.get(`/itineraries/${fresh}`), 404)
    await refused(owner.put(`/itineraries/${id}/trip`, trip), 400)
    expect(contents(await read(owner, id))).toEqual(fullTrip())
  })

  test("a place listed twice on a day is on it once", async () => {
    const days = `/itineraries/${id}/days`
    await ok(owner.put(`${days}/d5/stops`, { placeIds: ["k-plain", "a-ramen", "k-plain"] }))
    expect((await dayOf(owner, id, "d5")).placeIds).toEqual(["k-plain", "a-ramen"])
    await ok(owner.put(`${days}/d1/route`, { placeIds: ["k-plain", "a-ramen", "k-plain"], legs: [] }))
    expect((await dayOf(owner, id, "d1")).placeIds).toEqual(["k-plain", "a-ramen", "z-temple"])
    const trip = fullTrip()
    trip.days[1].placeIds.push("a-ramen")
    await ok(owner.put(`/itineraries/${id}/trip`, trip))
    expect(contents(await read(owner, id))).toEqual(fullTrip())
  })

  test("a body over 4 MB is 413, whether or not it says how long it is", async () => {
    const big = JSON.stringify({ id: uid(), name: "x".repeat(LIMITS.bodyBytes) })
    await refused(owner.send("POST", "/itineraries", big), 413)
    await refused(owner.send("POST", "/itineraries", big, { "Content-Length": String(big.length) }), 413)
    await refused(owner.send("PUT", `/itineraries/${id}/trip`, big), 413)
  })

  test("unknown routes are 404 in JSON", async () => {
    for (const [method, url] of [["GET", "/"], ["GET", "/nope"], ["GET", "/me/nope"], ["POST", "/me"], ["DELETE", "/itineraries"], ["GET", `/itineraries/${id}/places`], ["PUT", `/itineraries/${id}`], ["GET", `/itineraries/${id}/days/d9/nope`]]) {
      await refused(owner.send(method, url), 404)
    }
    await refused(browser(t).get("/nope"), 404)
  })

  test("ids in the address that can't exist are 404, not a crash", async () => {
    for (const odd of ["%00", "a%00b", "%F0%9F%8D%9C", "%27%3B--", "%2e%2e%2f", "x".repeat(3000), "%ff"]) {
      await refused(owner.get(`/itineraries/${odd}`), 400, 404)
      await refused(owner.patch(`/itineraries/${id}/places/${odd}`, { name: "x" }), 400, 404)
      await refused(owner.put(`/itineraries/${id}/days/d9/stops/${odd}`), 400, 404)
      expect((await owner.del(`/itineraries/${id}/days/${odd}`)).status).toBeLessThan(500)
    }
    expect(contents(await read(owner, id))).toEqual(fullTrip())
  })
})

describe("what Sky may answer", () => {
  const cost = { amount: 5, currency: "USD", estimate: true }
  const takes = (event: object) => SkyEvent.safeParse(event).success
  const edit = (...edits: object[]) => ({ type: "edit", edits })

  test("every change to a trip", () => {
    const edits = [
      { op: "removePlace", placeId: "p" },
      { op: "removeStop", dayId: "d", placeId: "p" },
      { op: "moveStop", placeId: "p", fromDayId: null, toDayId: "d", afterId: null, first: true },
      { op: "moveStop", placeId: "p", fromDayId: "d", toDayId: "d", afterId: "q", first: false },
      { op: "orderDay", dayId: "d", placeIds: ["p", "q"] },
      { op: "updatePlace", placeId: "p", categoryId: "eat" },
      { op: "updatePlace", placeId: "p", name: "New", notes: null, meal: null, booking: null, cost: null },
      { op: "updatePlace", placeId: "p", notes: "Early", meal: "lunch", booking: "needed", cost },
      { op: "addDay", name: "Day 2", date: "" },
      { op: "addDay", id: "d", name: "Day 2", date: "" },
      { op: "updateDay", dayId: "d", date: "2027-04-02" },
      { op: "removeDay", dayId: "d" },
      { op: "swapDays", dayId: "d", withDayId: "e" },
      { op: "addCategory", name: "Bars" },
      { op: "updateCategory", categoryId: "eat", color: "#ffffff" },
      { op: "removeCategory", categoryId: "eat" },
      { op: "renameTrip", name: "Japan" },
      { op: "setBudget", budget: { amount: 2000, currency: "EUR" } },
      { op: "setBudget", budget: null },
    ]
    expect(SkyEvent.parse(edit(...edits))).toEqual(edit(...edits))
  })

  test.each([
    { op: "removeEverything" },
    { op: "removePlace" },
    { op: "removePlace", placeId: "a/b" },
    { op: "removeStop", placeId: "p" },
    { op: "moveStop", placeId: "p", fromDayId: "d", toDayId: null, afterId: null, first: false },
    { op: "moveStop", placeId: "p", fromDayId: "d", toDayId: "d", afterId: "p", first: false },
    { op: "moveStop", placeId: "p", fromDayId: "d", toDayId: "d", afterId: "q", first: true },
    { op: "orderDay", dayId: "d", placeIds: [] },
    { op: "updatePlace", placeId: "p" },
    { op: "updatePlace", placeId: "p", name: null },
    { op: "updatePlace", placeId: "p", meal: "brunch" },
    { op: "updatePlace", placeId: "p", cost: { amount: 5, currency: "USD" } },
    { op: "addDay", name: "Day 2", date: "tomorrow" },
    { op: "addDay", id: "a b", name: "Day 2", date: "" },
    { op: "updateDay", dayId: "d" },
    { op: "swapDays", dayId: "d", withDayId: "d" },
    { op: "addCategory", name: " " },
    { op: "updateCategory", categoryId: "eat" },
    { op: "updateCategory", categoryId: "eat", color: "red" },
    { op: "renameTrip", name: "x".repeat(61) },
    { op: "setBudget" },
    { op: "setBudget", budget: { amount: -1, currency: "EUR" } },
  ])("not %j", (bad) => {
    expect(takes(edit(bad))).toBe(false)
  })

  test("from 1 to 100 changes", () => {
    const some = (n: number) => edit(...Array.from({ length: n }, () => ({ op: "removePlace", placeId: "p" })))
    expect([0, 1, 100, 101].map((n) => takes(some(n)))).toEqual([false, true, true, false])
  })

  const hotel = {
    name: "Hotel", address: "Osaka", lat: 34.7, lng: 135.5, stars: 4, rating: 8.7, night: 90, total: 180, nights: 2, currency: "USD", site: "Booking.com", url: "https://www.trivago.com/x",
    checkIn: "2027-04-02", checkOut: "2027-04-04", photo: "https://imgcy.trivago.com/x.jpg",
  }
  const hotels = (over: object, put: unknown = null) => ({ type: "hotels", hotels: [{ ...hotel, ...over }], put })

  test("hotels with a price, only linking to trivago", () => {
    expect(takes(hotels({}))).toBe(true)
    expect(takes(hotels({ stars: undefined, rating: undefined, photo: undefined }, { dayIds: ["d"], replaces: "p" }))).toBe(true)
    expect(takes(hotels({}, { dayIds: [], replaces: null }))).toBe(true)
    const bad = [
      { name: "" }, { lat: 91 }, { stars: 6 }, { rating: 87 }, { night: 0 }, { total: -1 }, { nights: 0 }, { currency: "usd" }, { site: "" },
      { url: "http://www.trivago.com/x" }, { url: "javascript:alert(1)" }, { url: "https://trivago.com.evil.example/" }, { url: "https://eviltrivago.com/" }, { url: "https://trivago.com@evil.example/" },
      { photo: "https://evil.example/x.jpg" }, { checkIn: "2027-04-04" }, { checkOut: "" },
    ]
    for (const over of bad) expect(takes(hotels(over)), JSON.stringify(over)).toBe(false)
    expect(takes(hotels({}, { dayIds: ["a b"], replaces: null }))).toBe(false)
    expect(takes({ type: "hotels", hotels: Array(11).fill(hotel), put: null })).toBe(false)
    expect(takes({ type: "hotels", hotels: [], put: null })).toBe(true)
    expect(takes({ type: "hotels", hotels: [], put: { dayIds: [], replaces: null } })).toBe(false)
  })

  test("a stop that takes the place of another, and one from before that was possible", () => {
    const stop = { spot: { name: "A", kind: "food", localName: "", address: "", said: "", source: null }, day: 1, meal: null, spare: false, after: "" }
    expect(SkyEvent.parse({ type: "stop", stop })).toMatchObject({ stop: { replaces: null } })
    expect(takes({ type: "stop", stop: { ...stop, replaces: "p", cost } })).toBe(true)
    expect(takes({ type: "stop", stop: { ...stop, replaces: "a b" } })).toBe(false)
    expect(takes({ type: "stop", stop: { ...stop, cost: { ...cost, currency: "dollars" } } })).toBe(false)
  })
})

describe("limits", () => {
  const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i))

  test("categories, days, stops and places", async () => {
    const trip: Trip = {
      categories: many(LIMITS.categories, (i) => aCategory({ id: `c${i}` })),
      places: many(LIMITS.places, (i) => aPlace({ id: `p${i}`, categoryId: `c${i % LIMITS.categories}` })),
      days: many(LIMITS.days, (i) => ({ ...aDay({ id: `d${i}` }), placeIds: i === 0 ? many(LIMITS.stops, (k) => `p${k}`) : [] })),
      display: FIRST_DISPLAY,
    }
    const { id } = await newItinerary(owner, trip)
    const url = `/itineraries/${id}`
    expect(contents(await read(owner, id))).toEqual(trip)

    await refused(owner.post(`${url}/categories`, aCategory()), 422)
    await refused(owner.post(`${url}/places`, { place: aPlace({ categoryId: "c0" }) }), 422)
    await refused(owner.post(`${url}/days`, aDay()), 422)
    await refused(owner.put(`${url}/days/d0/stops/p300`), 422)
    // Sending what's already there again still works when it's full.
    await ok(owner.post(`${url}/categories`, trip.categories[0]))
    await ok(owner.post(`${url}/places`, { place: trip.places[0] }))
    await ok(owner.post(`${url}/days`, aDay({ id: "d0" })))
    await ok(owner.put(`${url}/days/d0/stops/p0`))
    // Straight onto a full day: refused whole, so the place isn't saved either.
    await gone(owner.del(`${url}/places/p1999`))
    await refused(owner.post(`${url}/places`, { place: aPlace({ id: "extra", categoryId: "c0" }), dayIds: ["d0"] }), 422)
    const after = await read(owner, id)
    expect(after.places).toHaveLength(LIMITS.places - 1)
    expect(after.days[0].placeIds).toHaveLength(LIMITS.stops)

    // A file with more than fits.
    await refused(owner.put(`${url}/trip`, { ...trip, categories: [...trip.categories, aCategory()] }), 400, 422)
    await refused(owner.put(`${url}/trip`, { ...trip, places: [...trip.places, aPlace({ categoryId: "c0" })] }), 400, 422)
    await refused(owner.put(`${url}/trip`, { ...trip, days: [...trip.days, { ...aDay(), placeIds: [] }] }), 400, 422)
    await refused(owner.put(`${url}/days/d0/stops`, { placeIds: many(LIMITS.stops + 1, (i) => `p${i}`) }), 400, 422)
  })

  test("itineraries", async () => {
    const who = await signUp(t)
    const start = (await list(who)).itineraries.length
    let last = ""
    for (let i = start; i < LIMITS.itineraries; i++) last = (await newItinerary(who)).id
    await refused(who.post("/itineraries", { id: uid(), name: "One more" }), 422)
    await ok(who.post("/itineraries", { id: last, name: "Again" }))
    expect((await list(who)).itineraries).toHaveLength(LIMITS.itineraries)
  })
})

describe("text and numbers", () => {
  const ODD = [
    "🍜👩‍👩‍👧‍👦 東京 مرحبا Ωé",
    `"quotes" 'single' \`ticks\` \\ back\\\\slashes \\n \\u0000`,
    "<script>alert(1)</script> &amp; <b>",
    "'; drop table place; -- $1 %s ${x} {{x}}",
    "line\nbreak\ttab\r\nend",
    "null",
  ]
  test.each(ODD)("%j comes back as it was", async (text) => {
    const { id } = await newItinerary(owner)
    const url = `/itineraries/${id}`
    await ok(owner.patch("/me", { name: text }))
    expect((await getMe(owner)).user.name).toBe(text)
    await ok(owner.patch(url, { name: text.slice(0, 60) }))
    const category = aCategory({ name: text })
    const place = aPlace({ name: text, address: text, notes: text, website: text, categoryId: category.id })
    const day = aDay({ name: text })
    const other = aPlace()
    await ok(owner.post(`${url}/categories`, category), 201)
    await ok(owner.post(`${url}/places`, { place }), 201)
    await ok(owner.post(`${url}/places`, { place: other }), 201)
    await ok(owner.post(`${url}/days`, day), 201)
    const legs = [{ fromId: place.id, toId: other.id, minutes: 1, steps: [{ mode: "bus" as const, minutes: 1, line: text, from: text, to: text, toward: text }] }]
    await ok(owner.put(`${url}/days/${day.id}/route`, { placeIds: [place.id, other.id], legs }))
    const after = await read(owner, id)
    expect(after.name).toBe(text.slice(0, 60))
    expect(after.categories.at(-1)).toEqual(category)
    expect(after.places).toEqual([place, other])
    expect(after.days).toEqual([{ ...day, placeIds: [place.id, other.id], legs }])
    // And edited rather than made.
    await ok(owner.patch(`${url}/places/${other.id}`, { notes: text }))
    expect((await read(owner, id)).places[1].notes).toBe(text)
  })

  test("half an emoji doesn't break anything", async () => {
    const { id } = await newItinerary(owner)
    const trip = fullTrip()
    const half = "\ud83c"
    trip.places[0].notes = half
    trip.days[0].legs![0].steps[0].line = half
    trip.display.categoryFilter = half
    const res = await owner.put(`/itineraries/${id}/trip`, trip)
    expect([200, 400], await res.clone().text()).toContain(res.status)
    await read(owner, id)
  })

  test("the longest text and the furthest dates allowed", async () => {
    const { id } = await newItinerary(owner)
    const long = aPlace({ name: "界".repeat(500), address: "界".repeat(1000), notes: "界".repeat(20_000), website: "x".repeat(2000), createdAt: Date.UTC(9999, 11, 31, 23, 59, 59, 999) })
    expect(await ok(owner.post(`/itineraries/${id}/places`, { place: long }), 201)).toEqual(long)
    expect((await read(owner, id)).places).toEqual([long])
    for (const date of ["0001-01-01", "9999-12-31"]) {
      const day = aDay({ date })
      expect(await ok(owner.post(`/itineraries/${id}/days`, day), 201)).toEqual({ ...day, placeIds: [] })
      expect((await dayOf(owner, id, day.id)).date).toBe(date)
    }
    // Postgres has no year 0.
    const res = await owner.post(`/itineraries/${id}/days`, aDay({ date: "0000-01-01" }))
    expect(res.status, await res.text()).toBeLessThan(500)
  })
})

describe("overlapping requests", () => {
  const together = <T>(n: number, run: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => run(i)))
  const positions = async (query: ReturnType<typeof sql>) => {
    const { rows } = (await t.db.execute(query)) as unknown as { rows: { position: number }[] }
    return rows.map((r) => r.position)
  }

  test("20 places at once all stay, each with its own position", async () => {
    const { id } = await newItinerary(owner)
    await ok(owner.post(`/itineraries/${id}/days`, aDay({ id: "d" })), 201)
    const places = Array.from({ length: 20 }, () => aPlace())
    await together(20, (i) => ok(owner.post(`/itineraries/${id}/places`, { place: places[i], dayIds: ["d"] }), 201))
    const after = await read(owner, id)
    const ids = places.map((p) => p.id).sort()
    expect(after.places.map((p) => p.id).sort()).toEqual(ids)
    expect([...after.days[0].placeIds].sort()).toEqual(ids)
    expect(new Set(await positions(sql`select position from place where itinerary_id = ${id}`)).size).toBe(20)
    expect(new Set(await positions(sql`select position from day_stop where itinerary_id = ${id}`)).size).toBe(20)
    expect((await read(owner, id)).places).toEqual(after.places)
  })

  test("20 stops, categories and days at once all stay", async () => {
    const places = Array.from({ length: 20 }, (_, i) => aPlace({ id: `p${i}`, categoryId: "stays" }))
    const { id } = await newItinerary(owner, { ...fullTrip(), categories: [aCategory({ id: "stays" })], places, days: [{ ...aDay({ id: "d" }), placeIds: [] }] })
    await together(20, (i) => ok(owner.put(`/itineraries/${id}/days/d/stops/p${i}`)))
    await together(20, (i) => ok(owner.post(`/itineraries/${id}/categories`, aCategory({ id: `c${i}` })), 201))
    await together(20, (i) => ok(owner.post(`/itineraries/${id}/days`, aDay({ id: `d${i}` })), 201))
    const after = await read(owner, id)
    expect([...after.days[0].placeIds].sort()).toEqual(places.map((p) => p.id).sort())
    expect(after.categories).toHaveLength(21)
    expect(after.days).toHaveLength(21)
    for (const table of ["day_stop", "category", "day"]) {
      const all = await positions(sql`select position from ${sql.identifier(table)} where itinerary_id = ${id}`)
      expect(new Set(all).size, table).toBe(all.length)
    }
  })

  test("the same request ten times at once makes one thing", async () => {
    const id = uid()
    const made = await together(10, () => owner.post("/itineraries", { id, name: "Trip", trip: fullTrip() }))
    expect(made.map((r) => r.status).sort()).toEqual([...Array(9).fill(200), 201])
    const place = aPlace()
    const added = await together(10, () => owner.post(`/itineraries/${id}/places`, { place, dayIds: ["d5"] }))
    expect(added.map((r) => r.status).sort()).toEqual([...Array(9).fill(200), 201])
    for (const res of await together(10, () => owner.put(`/itineraries/${id}/days/d5/stops/z-temple`))) expect(res.status).toBe(200)
    expect((await dayOf(owner, id, "d5")).placeIds).toEqual([place.id, "z-temple"])
    for (const res of await together(10, () => owner.del(`/itineraries/${id}/places/${place.id}`))) expect(res.status).toBe(204)
    expect(contents(await read(owner, id)).places).toEqual(fullTrip().places)
  })

  test("imports, edits and deletes at once never break it", async () => {
    const { id } = await newItinerary(owner, fullTrip())
    const url = `/itineraries/${id}`
    const answers = await together(24, (i) => {
      const calls: Call[] = [
        ["PUT", `${url}/trip`, fullTrip()],
        ["DELETE", `${url}/categories/stays`],
        ["PUT", `${url}/days/d9/stops/k-plain`],
        ["PUT", `${url}/days/d9/stops`, { placeIds: ["a-ramen", "z-temple"] }],
        ["DELETE", `${url}/places/a-ramen`],
        ["PUT", `${url}/days/d9/route`, { placeIds: ["z-temple", "a-ramen"], legs: [aLeg("z-temple", "a-ramen")] }],
      ]
      return owner.send(...calls[i % calls.length])
    })
    // A place may be gone by the time its request is handled, but nothing may crash.
    for (const res of answers) expect(res.status, await res.text()).toBeLessThan(500)
    await ok(owner.put(`${url}/trip`, fullTrip()))
    expect(contents(await read(owner, id))).toEqual(fullTrip())
  })

  test("the last two itineraries can be deleted at once", async () => {
    const who = await signUp(t)
    const [a, b] = [await newItinerary(who), await newItinerary(who)]
    for (const { id } of (await list(who)).itineraries) if (id !== a.id && id !== b.id) await ok(who.del(`/itineraries/${id}`))
    const answers = await Promise.all([who.del(`/itineraries/${a.id}`), who.del(`/itineraries/${b.id}`)])
    expect(answers.map((r) => r.status)).toEqual([200, 200])
    expect(await list(who)).toEqual({ currentId: null, itineraries: [] })
  })
})

describe("the tables", () => {
  const rowsOf = async (app: TestApp, query: ReturnType<typeof sql>) => ((await app.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows
  test("every one has row level security, and no policy that opens it", async () => {
    const tables = await rowsOf(t, sql`select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')`)
    expect(tables.length).toBeGreaterThan(10)
    expect(tables.filter((table) => !table.relrowsecurity).map((table) => table.relname)).toEqual([])
    expect(await rowsOf(t, sql`select tablename from pg_policies`)).toEqual([])
    // Views ignore it unless told otherwise, so there should be none.
    expect(await rowsOf(t, sql`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('v', 'm', 'f')`)).toEqual([])
  })

  /** How many rows each table has. */
  async function counts(app: TestApp) {
    // How much each network asked today. It's a scrambled address without an account, and stays so a new one doesn't start over.
    await app.db.execute(sql`delete from usage where key like 'sky-network:%' and user_id is null`)
    const tables = await rowsOf(app, sql`select table_name from information_schema.tables where table_schema = 'public'`)
    const all: Record<string, number> = {}
    for (const { table_name } of tables) {
      const [{ n }] = await rowsOf(app, sql`select count(*)::int as n from ${sql.identifier(String(table_name))}`)
      all[String(table_name)] = Number(n)
    }
    return all
  }
  /** Someone with a row in every table that is about a person. */
  async function everything(app: TestApp) {
    const who = await signUp(app)
    const { id } = await newItinerary(who, fullTrip())
    // Someone else who is in it, and whose own trip they're in.
    const [friend] = await app.db.select({ id: schema.user.id }).from(schema.user).where(ne(schema.user.id, who.id)).limit(1)
    if (friend) await app.db.insert(schema.member).values({ itineraryId: id, userId: friend.id })
    else await app.db.insert(schema.member).values({ itineraryId: id, userId: who.id })
    await ok(who.post(`/itineraries/${id}/here`, {}))
    await ok(who.post("/invitations/code", { itineraryId: id }))
    await ok(who.send("PUT", "/me/avatar", PNG, { "Content-Type": "image/png" }))
    await ok(who.patch("/me/settings", { sidebarWidth: 300 }))
    await app.db.insert(schema.subscription).values({ userId: who.id, plan: "plus" })
    // Counts what they asked. The free try, which stays, is in plans.test.ts.
    const answer = await who.post("/chat", { question: "Where do locals eat?", language: "en", trip: { places: [], days: [] } })
    expect(answer.status).toBe(200)
    await answer.text()
    return who
  }
  // Not about anyone: attempts by address, tokens that run out by themselves, and what Sky found.
  const SHARED = ["rate_limit", "verification", "sky_search"]

  test.each([
    ["the row", (app: TestApp, who: Person) => app.db.execute(sql`delete from "user" where id = ${who.id}`)],
    ["the account", (_: TestApp, who: Person) => ok(who.post("/auth/delete-user", { password: PASSWORD }))],
  ])("deleting a user (%s) leaves nothing of theirs, and everything of others", async (_, remove) => {
    const app = await makeApp()
    const other = await everything(app)
    const alone = await counts(app)
    for (const [table, n] of Object.entries(alone)) if (!SHARED.includes(table)) expect(n, table).toBeGreaterThan(0)
    const who = await everything(app)
    await remove(app, who)
    const after = await counts(app)
    for (const table of SHARED) {
      delete after[table]
      delete alone[table]
    }
    expect(after).toEqual(alone)
    await getMe(other)
  })

  test("the database itself refuses what doesn't fit", async () => {
    const { id } = await newItinerary(owner, fullTrip())
    const other = await newItinerary(owner, { ...fullTrip(), places: [], days: [] })
    const bad = [
      sql`insert into category values (${"nope"}, 'x', 'x', '#ffffff', 0)`,
      sql`insert into category values (${id}, 'x', 'x', 'red', 0)`,
      sql`insert into category values (${id}, 'stays', 'x', '#ffffff', 0)`,
      sql`update place set category_id = 'nope' where itinerary_id = ${id}`,
      sql`update place set lat = 91 where itinerary_id = ${id}`,
      sql`update place set lng = 'NaN' where itinerary_id = ${id}`,
      sql`update place set meal = 'brunch' where itinerary_id = ${id}`,
      sql`insert into day_stop values (${id}, 'd9', 'nope', 0)`,
      sql`insert into day_stop values (${id}, 'nope', 'z-temple', 0)`,
      // A place of one itinerary on a day of another.
      sql`insert into day_stop values (${other.id}, 'd9', 'z-temple', 0)`,
      sql`insert into itinerary (id, user_id, display) values ('x', 'nope', '{}')`,
      sql`insert into "user" (id, name, email) values ('x', 'x', ${owner.email})`,
      sql`update user_settings set current_itinerary_id = 'nope' where user_id = ${owner.id}`,
    ]
    const saved: number[] = []
    for (const [i, query] of bad.entries()) await t.db.execute(query).then(() => saved.push(i), () => {})
    expect(saved, "queries that went through").toEqual([])
    expect(contents(await read(owner, id))).toEqual(fullTrip())
  })

  test("the migrations match schema.ts", async () => {
    const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api")
    const folder = new URL("../server/db/migrations/meta/", import.meta.url)
    const latest = (await readdir(folder)).filter((f) => f.endsWith("_snapshot.json")).sort().at(-1)!
    const snapshot = JSON.parse(await readFile(new URL(latest, folder), "utf8"))
    expect(await generateMigration(snapshot, generateDrizzleJson({ ...schema }))).toEqual([])
  })
})

test("scripts in the pages are the ones that vercel.json lets run", async () => {
  const { headers } = JSON.parse(await readFile("vercel.json", "utf8")) as { headers: { headers: { key: string; value: string }[] }[] }
  const policy = headers[0]!.headers.find((h) => h.key === "Content-Security-Policy")!.value
  expect(policy).not.toMatch(/'unsafe-(inline|eval)'/)
  const pages = (await readdir(".")).filter((name) => name.endsWith(".html"))
  const wanted = new Set<string>()
  for (const page of pages)
    for (const [, script] of (await readFile(page, "utf8")).matchAll(/<script>([^]*?)<\/script>/g)) wanted.add(`'sha256-${createHash("sha256").update(script!).digest("base64")}'`)
  expect([...policy.matchAll(/'sha256-[^']+'/g)].map(([hash]) => hash).sort()).toEqual([...wanted].sort())
})
