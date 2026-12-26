import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { FIRST_CATEGORIES, FIRST_DISPLAY, Trip, type Access, type FullItinerary, type Settings } from "../shared/api.js"

// The browser's code has its own TypeScript settings (tsconfig.app.json), so it's loaded without its types here.
const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)

class FakeStorage {
  #items = new Map<string, string>()
  full = false
  get length() {
    return this.#items.size
  }
  key = (i: number) => [...this.#items.keys()][i] ?? null
  getItem = (k: string) => this.#items.get(k) ?? null
  removeItem = (k: string) => void this.#items.delete(k)
  setItem = (k: string, v: string) => {
    if (this.full) throw new DOMException("Full", "QuotaExceededError")
    this.#items.set(k, String(v))
  }
}

const ACCESS: Access = { plan: null, endsAt: null, renewsAt: null, paid: false, trips: 100, people: 5, maps: "google", ratings: true, sky: { max: 30, left: 30, per: "day" }, mustConfirm: false }

type Change = { method: string; path: string; body?: unknown }
type Sent = Change[]
const at = (path: string, body?: unknown): Change => ({ method: "PATCH", path, body })
const paths = (sent: Sent) => sent.map((c) => c.path)

let storage: FakeStorage
beforeEach(() => {
  vi.resetModules()
  storage = new FakeStorage()
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("sessionStorage", new FakeStorage())
  // Just enough of a page for the language and the outbox.
  const node = { appendChild: () => {} }
  vi.stubGlobal("addEventListener", () => {})
  vi.stubGlobal("location", { search: "", pathname: "/app", hash: "" })
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => node, createTextNode: () => node, addEventListener: () => {} })
})
afterEach(() => vi.unstubAllGlobals())

/** One tab holds the lock at a time, like the browser's. */
function fakeLock() {
  let last: Promise<void> = Promise.resolve()
  return (_name: string, run: () => Promise<void>) => (last = last.then(run))
}

describe("outbox", () => {
  async function setUp(send: (c: Change) => Promise<unknown>, more: object = {}) {
    const { Outbox } = await load("sync")
    const { ApiRequestError } = await load("api")
    const dropped: Sent = []
    const signedOut = vi.fn()
    const options = { send, storage, retryMs: 1, lock: fakeLock(), onDrop: (c: Change) => dropped.push(c), onSignedOut: signedOut, ...more }
    const fail = (status: number) => new ApiRequestError(status, "internal", "No")
    return { make: (user = "u1") => new Outbox(user, options), dropped, signedOut, fail }
  }

  test("sends one at a time, in order", async () => {
    const sent: Sent = []
    let active = 0
    const { make } = await setUp(async (c) => {
      expect(++active).toBe(1)
      await new Promise((r) => setTimeout(r, Math.random() * 3))
      active--
      sent.push(c)
    })
    const box = make()
    for (let i = 0; i < 12; i++) box.add(at(`/${i}`))
    expect(await box.settle(2000)).toBe(true)
    expect(paths(sent)).toEqual(Array.from({ length: 12 }, (_, i) => `/${i}`))
    expect(storage.length).toBe(0)
  })

  test("tries again after network errors, 5xx and 429, keeping the order", async () => {
    const answers = [0, 500, 503, 429]
    const sent: Sent = []
    const trouble: boolean[] = []
    const setup = await setUp(
      async (c) => {
        const status = answers.shift()
        if (status !== undefined) throw setup.fail(status)
        sent.push(c)
      },
      { onTrouble: (stuck: boolean) => trouble.push(stuck) },
    )
    const box = setup.make()
    box.add(at("/a"))
    box.add(at("/b"))
    expect(await box.settle(2000)).toBe(true)
    expect(paths(sent)).toEqual(["/a", "/b"])
    expect(setup.dropped).toEqual([])
    expect(trouble).toEqual([true, false])
  })

  test("drops what the server refuses and carries on", async () => {
    const sent: Sent = []
    const setup = await setUp(async (c) => {
      if (c.path === "/bad") throw setup.fail(400)
      sent.push(c)
    })
    const box = setup.make()
    box.add(at("/bad"))
    box.add(at("/good"))
    expect(await box.settle(2000)).toBe(true)
    expect(paths(setup.dropped)).toEqual(["/bad"])
    expect(paths(sent)).toEqual(["/good"])
  })

  test("keeps everything when logged out, and sends it after a reload", async () => {
    let status = 401
    const sent: Sent = []
    const setup = await setUp(async (c) => {
      if (status) throw setup.fail(status)
      sent.push(c)
    })
    const box = setup.make()
    box.add(at("/a"))
    box.add(at("/b"))
    expect(await box.settle(2000)).toBe(false)
    expect(setup.signedOut).toHaveBeenCalledOnce()

    status = 0
    const other = setup.make("u2")
    expect(await other.settle(2000)).toBe(true)
    expect(sent).toEqual([]) // someone else's changes stay where they are

    expect(await setup.make().settle(2000)).toBe(true)
    expect(paths(sent)).toEqual(["/a", "/b"])
  })

  test("two tabs send each change once and never lose each other's", async () => {
    const sent: Sent = []
    const { make } = await setUp(async (c) => {
      await new Promise((r) => setTimeout(r, 1))
      sent.push(c)
    })
    const [one, two] = [make(), make()]
    for (let i = 0; i < 6; i++) (i % 2 ? one : two).add(at(`/${i}`))
    expect(await one.settle(2000)).toBe(true)
    expect(await two.settle(2000)).toBe(true)
    expect(paths(sent)).toEqual(["/0", "/1", "/2", "/3", "/4", "/5"])
  })

  test("never sends as someone else who logged in", async () => {
    const send = vi.fn(async () => {})
    const { make, signedOut } = await setUp(send)
    storage.setItem("skyhop:user", "u2")
    make().add(at("/a"))
    await vi.waitFor(() => expect(signedOut).toHaveBeenCalled())
    expect(send).not.toHaveBeenCalled()
    expect(storage.length).toBe(2)
  })

  test("holds back and merges settings, and sends them before the next change", async () => {
    const sent: Sent = []
    const { make } = await setUp(async (c) => void sent.push(c))
    const box = make()
    box.later(at("/i", { display: { view: "days", dayFilter: "a" } }))
    box.later(at("/i", { display: { dayFilter: "b" } }))
    expect(box.pending()).toEqual([])
    box.add(at("/next"))
    expect(await box.settle(2000)).toBe(true)
    expect(sent).toMatchObject([{ path: "/i", body: { display: { view: "days", dayFilter: "b" } } }, { path: "/next" }])
  })

  test("still sends when the browser's storage is full", async () => {
    const sent: Sent = []
    let online = false
    const setup = await setUp(async (c) => {
      if (!online) throw setup.fail(0)
      sent.push(c)
    })
    storage.full = true
    const box = setup.make()
    box.add(at("/a"))
    expect(box.unsaved).toBe(true)
    online = true
    expect(await box.settle(2000)).toBe(true)
    expect(box.unsaved).toBe(false)
    expect(paths(sent)).toEqual(["/a"])
  })
})

const OLD_TRIP = {
  version: 2,
  categories: FIRST_CATEGORIES,
  places: [
    { id: "p1", name: "Shrine", address: "Tokyo", lat: 35.6, lng: 139.7, categoryId: "destinations", createdAt: 1000, notes: "Early" },
    { id: "p2", name: "Ramen", address: "", lat: 35.7, lng: 139.8, categoryId: "eat", meal: "lunch", createdAt: 2000 },
  ],
  days: [{ id: "d1", name: "Day 1", date: "2026-04-01", placeIds: ["p1", "p2"], legs: [{ fromId: "p1", toId: "p2", minutes: 9, steps: [{ mode: "walk", minutes: 9 }] }] }],
}

describe("making a trip fit", () => {
  test("a good trip stays exactly the same", async () => {
    const { toTrip } = await load("itinerary")
    const { version: _, ...trip } = OLD_TRIP
    const good = { ...trip, display: { ...FIRST_DISPLAY, view: "days", dayFilter: "d1", collapsedDays: ["d1"] } }
    expect(toTrip(good)).toEqual(good)
  })

  test("odd ids, dangling references, long text and unknown fields", async () => {
    const { toTrip } = await load("itinerary")
    const trip = toTrip({
      extra: 1,
      categories: [{ id: "my cat!", name: "x".repeat(300), color: "red", old: true }],
      places: [
        { id: "a b", name: "n".repeat(600), address: null, lat: 1, lng: 190, categoryId: "my cat!", notes: `${"é".repeat(19_999)}😀`, website: "w".repeat(3000), meal: "brunch", createdAt: "?" },
        { id: "a b", name: "Same id\0", address: "", lat: 2, lng: 2, categoryId: "gone", createdAt: 5.4 },
        { id: "nowhere", name: "No position", address: "", categoryId: "my cat!" },
      ],
      days: [
        {
          id: "d/1",
          name: " ",
          date: "2026-02-30",
          placeIds: ["a b", "a b", "gone"],
          legs: [
            { fromId: "a b", toId: "a b", minutes: 1, steps: [{ mode: "walk", minutes: 1, line: null, odd: 1 }], noTransit: null },
            { fromId: "a b", toId: "a b", minutes: 2, steps: [] },
            { fromId: "a b", toId: "gone", minutes: 2, steps: [] },
          ],
        },
      ],
      display: { view: "map", categoryFilter: "my cat!", dayFilter: "gone", collapsedCategories: ["my cat!", "gone"], collapsedDays: "?" },
    })
    expect(Trip.parse(trip)).toEqual(trip)
    const [category] = trip.categories
    expect(trip.places).toHaveLength(2)
    expect(new Set(trip.places.map((p: { id: string }) => p.id)).size).toBe(2)
    expect(trip.places.every((p: { categoryId: string }) => p.categoryId === category.id)).toBe(true)
    expect(trip.places[0]).toMatchObject({ lng: -170, address: "" })
    expect(trip.places[0].notes).toBe("é".repeat(19_999))
    expect(trip.places[0]).not.toHaveProperty("website")
    expect(trip.places[1].name).toBe("Same id")
    expect(trip.days[0]).toMatchObject({ name: "Day", date: "", placeIds: [trip.places[0].id] })
    expect(trip.days[0].legs).toHaveLength(1)
    expect(trip.display).toEqual({ view: "places", categoryFilter: category.id, dayFilter: "all", collapsedCategories: [category.id], collapsedDays: [trip.days[0].id] })
  })

  test("a date the server wouldn't take doesn't stop the trip", async () => {
    const { toTrip } = await load("itinerary")
    const [place] = OLD_TRIP.places
    const trip = toTrip({ ...OLD_TRIP, places: [{ ...place, createdAt: 1.7e15 }] }) // microseconds
    expect(Trip.parse(trip)).toEqual(trip)
    expect(trip.places).toHaveLength(1)
  })

  test("without a list of folded sections, all of them are", async () => {
    const { toTrip } = await load("itinerary")
    expect(toTrip(OLD_TRIP).display).toMatchObject({ collapsedCategories: ["destinations", "stays", "eat"], collapsedDays: ["d1"] })
    expect(toTrip({ ...OLD_TRIP, display: { collapsedCategories: [], collapsedDays: [] } }).display).toMatchObject({ collapsedCategories: [], collapsedDays: [] })
  })

  test("an exported file imports the same", async () => {
    const { readItinerary, toTrip } = await load("itinerary")
    const trip = toTrip(OLD_TRIP)
    const data = { type: "skyhop-itinerary", version: 1, ...trip, display: { ...trip.display, sidebarWidth: 300 } }
    expect(await readItinerary(new File([JSON.stringify(data)], "a.json"))).toEqual({ ...trip, display: { ...trip.display, sidebarWidth: 300 } })
    await expect(readItinerary(new File(["{}"], "a.json"))).rejects.toThrow("This isn't a SkyHop itinerary.")
  })

  test("a budget and costs go along in a file, and odd ones are left out", async () => {
    const { readItinerary, toTrip } = await load("itinerary")
    const cost = { amount: 900, currency: "JPY", estimate: true }
    const [shrine, ramen] = OLD_TRIP.places
    const trip = toTrip({ ...OLD_TRIP, budget: { amount: 2000, currency: "USD" }, places: [shrine, { ...ramen, cost }] })
    expect(trip).toMatchObject({ budget: { amount: 2000, currency: "USD" }, places: [{ id: "p1" }, { cost }] })
    const file = (over: object) => new File([JSON.stringify({ type: "skyhop-itinerary", version: 1, ...trip, ...over })], "a.json")
    expect(await readItinerary(file({}))).toEqual(trip)
    expect(await readItinerary(file({ budget: { amount: "lots" } }))).not.toHaveProperty("budget")
    await expect(readItinerary(file({ places: [{ ...shrine, cost: 5 }] }))).rejects.toThrow("This itinerary file is damaged.")

    const odd = toTrip({ ...OLD_TRIP, budget: { amount: -5, currency: "USD" }, places: [{ ...shrine, cost: { amount: 5, currency: "yen" } }] })
    expect(odd).not.toHaveProperty("budget")
    expect(odd.places[0]).not.toHaveProperty("cost")
  })
})

test("waiting changes can be put on top of a trip that already has them", async () => {
  const { applyChange, newItinerary, toTrip } = await load("itinerary")
  const place = { ...OLD_TRIP.places[0], id: "p3" }
  const changes: Change[] = [
    { method: "PATCH", path: "/itineraries/i", body: { name: "Japan" } },
    { method: "PATCH", path: "/itineraries/i", body: { budget: { amount: 5, currency: "USD" } } },
    { method: "PATCH", path: "/itineraries/i/places/p1", body: { cost: { amount: 1, currency: "USD", estimate: true } } },
    { method: "POST", path: "/itineraries/i/days", body: { id: "d2", name: "Day 2", date: "" } },
    { method: "POST", path: "/itineraries/i/places", body: { place, dayIds: ["d2"] } },
    { method: "PATCH", path: "/itineraries/i/places/p1", body: { notes: null, meal: "dinner" } },
    { method: "PUT", path: "/itineraries/i/days/d1/stops", body: { placeIds: ["p2", "p1"] } },
    { method: "PUT", path: "/itineraries/i/days/d1/stops/p3" },
    { method: "PUT", path: `/itineraries/i/categories/${place.categoryId}/places`, body: { placeIds: ["p3", "gone", "p1"] } },
    { method: "DELETE", path: "/itineraries/i/places/p2" },
    { method: "DELETE", path: "/itineraries/other/places/p1" },
  ]
  const start = newItinerary({ id: "i", name: null, trip: toTrip(OLD_TRIP) })
  const once = changes.reduce<FullItinerary>(applyChange, start)
  expect(once).toMatchObject({ name: "Japan", budget: { amount: 5, currency: "USD" } })
  expect(once.places[1].cost).toEqual({ amount: 1, currency: "USD", estimate: true })
  expect(once.places.map((p: { id: string }) => p.id)).toEqual(["p3", "p1"])
  expect(once.places[1]).not.toHaveProperty("notes")
  expect(once.days).toMatchObject([{ placeIds: ["p1", "p3"], legs: [] }, { placeIds: ["p3"] }])
  expect(changes.reduce<FullItinerary>(applyChange, once)).toEqual(once)
  // Cleared, and gone with everything else when a file without one is opened.
  expect(applyChange(once, { method: "PATCH", path: "/itineraries/i", body: { budget: null } }).budget).toBeUndefined()
  expect(applyChange(once, { method: "PUT", path: "/itineraries/i/trip", body: toTrip(OLD_TRIP) }).budget).toBeUndefined()
})

describe("the first time someone logs in", () => {
  const NO_SETTINGS: Settings = { currentItineraryId: null, sidebarWidth: null, routeBikes: true, stayFilters: null, language: null }
  type Posted = { id: string; name: string | null; open: boolean; trip: Trip }

  function fakeServer(refuse: (post: Posted) => number = () => 0) {
    const posts: Posted[] = []
    const patches: unknown[] = []
    vi.stubGlobal("fetch", async (url: string, { method, body }: { method: string; body?: string }) => {
      const json = body ? JSON.parse(body) : undefined
      if (method === "PATCH" && url === "/api/me/settings") {
        patches.push(json)
        return Response.json({ ...NO_SETTINGS, ...json })
      }
      if (method !== "POST" || url !== "/api/itineraries") throw new Error(`Unexpected ${method} ${url}`)
      const status = refuse(json)
      if (status) return Response.json({ error: { code: "internal", message: "No" } }, { status })
      Trip.parse(json.trip)
      if (!posts.some((p) => p.id === json.id)) posts.push(json)
      return Response.json(json, { status: 201 })
    })
    return { posts, patches }
  }

  const saveOld = () => {
    const open = { ...OLD_TRIP, places: OLD_TRIP.places.slice(0, 1) }
    storage.setItem("skyhop:v1", JSON.stringify(open))
    storage.setItem(
      "skyhop:itineraries",
      JSON.stringify({
        currentId: "second",
        items: [
          { id: "first", name: "My itinerary", version: 2, trip: { ...OLD_TRIP, display: { ...FIRST_DISPLAY, sidebarWidth: 300 } } },
          { id: "second", name: "Italy" },
          { id: "third", name: "My itinerary", version: 2, trip: { ...OLD_TRIP, places: [], days: [], display: FIRST_DISPLAY } },
        ],
      }),
    )
    storage.setItem("skyhop:collapsed-days", '["d1"]')
    storage.setItem("skyhop:sidebar-width", "320")
    storage.setItem("skyhop:route-bikes", "off")
  }
  const backup = () => ["skyhop:v1", "skyhop:itineraries", "skyhop:collapsed-days"].map((k) => storage.getItem(k))

  test("everything moves once, and only to them", async () => {
    saveOld()
    const before = backup()
    const { posts, patches } = fakeServer()
    const { moveIn } = await load("library")
    const settings = await moveIn("u1", NO_SETTINGS)
    expect(posts.map((p) => [p.name, p.open, p.trip.places.length])).toEqual([
      [null, false, 2],
      ["Italy", true, 1],
    ])
    expect(posts[1].trip.display.collapsedDays).toEqual(["d1"])
    expect(posts[1].trip.days[0].placeIds).toEqual(["p1"])
    expect(patches).toEqual([{ sidebarWidth: 320, routeBikes: false }])
    expect(settings).toMatchObject({ sidebarWidth: 320, routeBikes: false })
    expect(storage.getItem("skyhop:moved")).toBe("u1")
    expect(backup()).toEqual(before)

    await moveIn("u2", NO_SETTINGS)
    await moveIn("u1", NO_SETTINGS)
    expect(posts).toHaveLength(2)
  })

  test("from the version with folding and languages: what was open, the language, and no made-up name", async () => {
    storage.setItem("skyhop:v1", JSON.stringify(OLD_TRIP))
    storage.setItem("skyhop:itineraries", JSON.stringify({ currentId: "a", items: [{ id: "a", name: "我的行程" }] }))
    storage.setItem("skyhop:collapsed-categories", '["eat"]') // from before, no longer used
    storage.setItem("skyhop:open-categories", '["eat"]')
    storage.setItem("skyhop:language", "zh")
    const { posts, patches } = fakeServer()
    const { moveIn } = await load("library")
    await moveIn("u1", NO_SETTINGS)
    expect(posts).toHaveLength(1)
    expect(posts[0].name).toBeNull()
    expect(posts[0].trip.display.collapsedCategories).toEqual(["destinations", "stays"])
    expect(posts[0].trip.display.collapsedDays).toEqual(["d1"]) // nothing remembered: folded
    expect(posts[0].trip.categories).toEqual(FIRST_CATEGORIES)
    expect(patches).toEqual([{ language: "zh" }])
  })

  test("in Spanish too", async () => {
    storage.setItem("skyhop:v1", JSON.stringify(OLD_TRIP))
    storage.setItem("skyhop:itineraries", JSON.stringify({ currentId: "a", items: [{ id: "a", name: "Mi itinerario" }] }))
    storage.setItem("skyhop:language", "es")
    const { posts, patches } = fakeServer()
    const { moveIn } = await load("library")
    await moveIn("u1", NO_SETTINGS)
    expect(posts.map((p) => p.name)).toEqual([null])
    expect(patches).toEqual([{ language: "es" }])
  })

  describe("the profile kept in the browser", () => {
    const PHOTO = "data:image/webp;base64,UklGRgAA"
    /** Answers about the account only, and lists what was changed. */
    function account(user: { name: string; image: string | null }, answer = () => 200) {
      const sent: unknown[] = []
      vi.stubGlobal("fetch", async (url: string, { method, body }: { method: string; body?: string | Blob }) => {
        if (method !== "GET") sent.push([method, url, body instanceof Blob ? [body.type, body.size] : JSON.parse(body!)])
        const status = method === "GET" ? 200 : answer()
        if (status !== 200) return Response.json({ error: { code: "internal", message: "No" } }, { status })
        return Response.json({ user: { id: "u1", email: "ann@example.com", ...user }, settings: NO_SETTINGS })
      })
      return sent
    }
    const keep = (profile: object) => storage.setItem("skyhop:profile", JSON.stringify(profile))

    test("the photo goes to the first person to log in, once", async () => {
      keep({ name: "Old name", image: PHOTO })
      const sent = account({ name: "Ann Lee", image: null })
      const { moveIn } = await load("library")
      await moveIn("u1", NO_SETTINGS)
      expect(sent).toEqual([["PUT", "/api/me/avatar", ["image/webp", 6]]])
      await moveIn("u1", NO_SETTINGS)
      await moveIn("u2", NO_SETTINGS)
      expect(sent).toHaveLength(1)
    })

    test("what the account has stays, but a name made from the address doesn't", async () => {
      keep({ name: " Ann Lee ", image: PHOTO })
      const sent = account({ name: "ann", image: "https://example.com/a.jpg" })
      const { moveIn } = await load("library")
      await moveIn("u1", NO_SETTINGS)
      expect(sent).toEqual([["PATCH", "/api/me", { name: "Ann Lee" }]])
    })

    test("tried again after trouble, but not once it's refused", async () => {
      keep({ name: "", image: PHOTO })
      let status = 503
      const sent = account({ name: "Ann Lee", image: null }, () => status)
      const { moveIn } = await load("library")
      await moveIn("u1", NO_SETTINGS)
      expect(storage.getItem("skyhop:moved")).toBeNull()
      status = 400
      await moveIn("u1", NO_SETTINGS)
      expect(storage.getItem("skyhop:moved")).toBe("u1")
      await moveIn("u1", NO_SETTINGS)
      expect(sent).toHaveLength(2)
    })
  })

  test("the account's own language wins", async () => {
    storage.setItem("skyhop:language", "zh")
    const { patches } = fakeServer()
    const { moveIn } = await load("library")
    expect(await moveIn("u1", { ...NO_SETTINGS, language: "en" })).toMatchObject({ language: "en" })
    expect(patches).toEqual([])
  })

  test("one that fails is kept and tried again, without repeating the others", async () => {
    saveOld()
    let failing = true
    const attempts: (string | null)[] = []
    const { posts } = fakeServer((p) => {
      attempts.push(p.name)
      return failing && p.name === "Italy" ? 400 : 0
    })
    const { moveIn } = await load("library")
    await moveIn("u1", NO_SETTINGS)
    expect(posts).toHaveLength(1)
    expect(storage.getItem("skyhop:moved")).toBeNull()

    failing = false
    await moveIn("u2", NO_SETTINGS) // not theirs
    expect(posts).toHaveLength(1)
    await moveIn("u1", NO_SETTINGS)
    expect(attempts).toEqual([null, "Italy", "Italy"])
    expect(posts).toHaveLength(2)
    expect(storage.getItem("skyhop:moved")).toBe("u1")
  })

  test("offline moves nothing, and the same ids are used next time", async () => {
    saveOld()
    const { moveIn } = await load("library")
    const ids: string[] = []
    vi.stubGlobal("fetch", async (url: string, { body }: { body?: string }) => {
      if (url === "/api/itineraries") ids.push(JSON.parse(body!).id)
      throw new TypeError("Failed to fetch")
    })
    await expect(moveIn("u1", NO_SETTINGS)).rejects.toThrow("Couldn't reach")
    expect(storage.getItem("skyhop:moved")).toBeNull()
    const { posts } = fakeServer()
    await moveIn("u1", NO_SETTINGS)
    expect(posts[0].id).toBe(ids[0])
    expect(storage.getItem("skyhop:moved")).toBe("u1")
  })

  test("an empty trip nobody touched isn't uploaded", async () => {
    storage.setItem("skyhop:v1", JSON.stringify({ version: 1, categories: FIRST_CATEGORIES.slice(0, 2), places: [] }))
    const { posts } = fakeServer()
    const { moveIn } = await load("library")
    await moveIn("u1", NO_SETTINGS)
    expect(posts).toEqual([])
    expect(storage.getItem("skyhop:moved")).toBe("u1")
  })
})

describe("with an account", () => {
  const blank = (id: string, more: Partial<FullItinerary> = {}): FullItinerary => ({
    id,
    name: null,
    categories: FIRST_CATEGORIES,
    places: [],
    days: [],
    display: FIRST_DISPLAY,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    maps: undefined as unknown as FullItinerary["maps"],
    ratings: undefined as unknown as boolean,
    ...more,
  })
  const summary = ({ id, name, places, days, createdAt, updatedAt }: FullItinerary) => ({ id, name, placeCount: places.length, dayCount: days.length, createdAt, updatedAt })

  /** Loads the planner's data from a server with these itineraries. The first is open. */
  async function open(trips: FullItinerary[], language: Settings["language"] = null, slow = false, access = ACCESS, more: object[] = []) {
    for (const trip of trips) {
      trip.maps ??= access.maps
      trip.ratings ??= access.ratings
    }
    const sent: Change[] = []
    const settings: Settings = { currentItineraryId: trips[0].id, sidebarWidth: null, routeBikes: true, stayFilters: null, language }
    vi.stubGlobal("fetch", async (url: string, { method, body }: { method: string; body?: string }) => {
      const path = url.replace("/api", "")
      if (method !== "GET") {
        const change = { method, path, ...(body && { body: JSON.parse(body) }) }
        sent.push(change)
        if (slow) await new Promise((done) => setTimeout(done, 300))
        // Like the real one, it has a trip that was sent along from then on.
        if (method === "POST" && path === "/itineraries" && !trips.some((t) => t.id === change.body.id)) {
          const made = blank(change.body.id, { name: change.body.name, maps: access.maps, ratings: access.ratings, ...change.body.trip })
          made.maps ??= access.maps
          made.ratings ??= access.ratings
          trips.push(made)
        }
        const gone = method === "DELETE" ? trips.findIndex((t) => path === `/itineraries/${t.id}`) : -1
        if (gone >= 0) trips.splice(gone, 1)
        return Response.json({})
      }
      if (path === "/me") return Response.json({ user: { id: "u1", name: "A", email: "a@example.com", image: null }, settings, access })
      if (path === "/itineraries") return Response.json({ currentId: trips[0]?.id ?? null, itineraries: [...trips.map(summary), ...more] })
      const asked = trips.find((t) => path === `/itineraries/${t.id}/version`)
      if (asked) return Response.json({ updatedAt: asked.updatedAt, maps: asked.maps, ratings: asked.ratings })
      const found = trips.find((t) => path === `/itineraries/${t.id}`)
      return found ? Response.json(found) : Response.json({ error: { code: "not_found", message: "This itinerary doesn't exist." } }, { status: 404 })
    })
    const library = await load("library")
    await library.start()
    // Settings are held back for a moment.
    const done = (count: number) => vi.waitFor(() => expect(sent).toHaveLength(count), 3000)
    return { library, sent, done }
  }
  const lines = (sent: Sent) => sent.map((c) => `${c.method} ${c.path}`)

  const FREE: Access = { plan: "free", endsAt: null, renewsAt: null, paid: false, trips: 1, people: 0, maps: "open", ratings: false, sky: { max: 1, left: 1, per: "once" }, mustConfirm: false }
  const outboxKeys = () => [...Array(localStorage.length)].map((_, i) => localStorage.key(i)).filter((k) => k?.startsWith("skyhop:outbox"))

  test("on Free, the trip is sent to the server like on any plan", async () => {
    const { library, sent, done } = await open([blank("a")], null, false, FREE)
    library.change("POST", "/days", { id: "d", name: "Day 1", date: "" })
    library.renameItinerary("Japan")
    await done(2)
    expect(lines(sent)).toEqual(["POST /itineraries/a/days", "PATCH /itineraries/a"])
    expect(outboxKeys()).toEqual([])
    expect(sessionStorage.length).toBe(0)
  })

  test("on Free, a second trip is refused here first, and a blank one only gets the name", async () => {
    const { library, sent, done } = await open([blank("a")], null, false, FREE)
    expect(library.canCreate()).toBe(true)
    library.createItinerary("Japan")
    expect(library.getLibrary()).toEqual({ currentId: "a", items: [{ id: "a", name: "Japan", placeCount: 0 }] })
    await done(1)
    expect(sent).toEqual([at("/itineraries/a", { name: "Japan" })])
    // Now it's in use.
    expect(library.canCreate()).toBe(false)
    expect(library.isOnSmallPlan()).toBe(true)
    expect(() => library.createItinerary("Korea")).toThrow("Free keeps one itinerary")
    expect(library.getLibrary().items).toHaveLength(1)
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(1)
  })

  test("on Free, a trip they joined doesn't take the place of their own", async () => {
    const joined = { ...summary(blank("g", { name: "Theirs" })), role: "guest" as const }
    const { library, sent, done } = await open([blank("a", { name: "Mine" })], null, false, { ...FREE, trips: 2 }, [joined])
    expect(library.canCreate()).toBe(true)
    library.createItinerary("Korea")
    await done(1)
    expect(lines(sent)).toEqual(["POST /itineraries"])
  })

  test("on Free, deleting the only trip makes room before the fresh one is made", async () => {
    const { library, sent } = await open([blank("a", { name: "Japan" })], null, false, FREE)
    expect(await library.deleteItinerary()).toBe(true)
    const { currentId, items } = library.getLibrary()
    expect(items).toEqual([{ id: currentId, name: null, placeCount: 0 }])
    await vi.waitFor(() => expect(lines(sent)).toEqual(["DELETE /itineraries/a", "POST /itineraries"]))
  })

  test("a trip the server marks as read-only is known as that", async () => {
    const { library } = await open([blank("a", { name: "Kept" })], null, false, FREE, [{ ...summary(blank("b", { name: "Not kept" })), readOnly: true as const }])
    expect(library.isReadOnly(library.getLibrary())).toBe(false)
    expect(library.getLibrary().items).toEqual([{ id: "a", name: "Kept", placeCount: 0 }, { id: "b", name: "Not kept", placeCount: 0, readOnly: true }])
    expect(library.isReadOnly({ ...library.getLibrary(), currentId: "b" })).toBe(true)
  })

  test("on Free, a place picked on the landing page takes the place of a trip that was never used, and of no other", async () => {
    sessionStorage.setItem("skyhop:starter", "kyoto")
    const { library, sent, done } = await open([blank("a")], null, false, FREE)
    expect(library.getTrip()).toMatchObject({ name: "Kyoto, Japan" })
    expect(library.getLibrary().items).toMatchObject([{ name: "Kyoto, Japan", placeCount: 6 }])
    await done(2)
    expect(lines(sent)).toEqual(["DELETE /itineraries/a", "POST /itineraries"])

    vi.resetModules()
    sessionStorage.setItem("skyhop:starter", "taipei")
    const used = await open([blank("a", { name: "Mine" })], null, false, FREE)
    expect(used.library.getLibrary().items).toMatchObject([{ id: "a", name: "Mine" }])
    expect(sessionStorage.getItem("skyhop:starter")).toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(used.sent).toEqual([])
  })

  test("a trip that a page kept in its tab, from before Free saved, is sent after the update", async () => {
    const made = { id: "000000000000001-aaaaaaaa", method: "POST", path: "/itineraries", body: { id: "t", name: "Japan", open: true } }
    const day = { id: "000000000000002-aaaaaaaa", method: "POST", path: "/itineraries/t/days", body: { id: "d", name: "Day 1", date: "" } }
    const items = [...[made, day].map((e) => [`skyhop:outbox:u1:${e.id}`, JSON.stringify(e)]), ["skyhop:outbox:u2:x", "{}"], ["skyhop:sky:u1:t", "{}"], ["other", "x"]]
    sessionStorage.setItem("skyhop:handoff", JSON.stringify({ at: Date.now(), items }))
    const { library, sent, done } = await open([blank("a", { name: "Saved before" })], null, false, FREE)
    await done(2)
    expect(lines(sent)).toEqual(["POST /itineraries", "POST /itineraries/t/days"])
    expect(library.getLibrary().items).toMatchObject([{ id: "a" }, { id: "t", name: "Japan" }])
    expect(localStorage.getItem("skyhop:sky:u1:t")).toBe("{}")
    expect(localStorage.getItem("skyhop:outbox:u2:x")).toBeNull()
    expect(localStorage.getItem("other")).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })

  test("a change that a plan doesn't allow is dropped and said, and the next ones still go", async () => {
    const { Outbox } = await load("sync")
    const { ApiRequestError } = await load("api")
    const dropped = vi.fn()
    const sent: string[] = []
    const send = async ({ path }: Change) => {
      if (path === "/itineraries/b") throw new ApiRequestError(402, "plan_required", "No")
      sent.push(path)
    }
    const box = new Outbox("u1", { send, lock: fakeLock(), onDrop: dropped, onSignedOut: () => {} })
    box.add(at("/itineraries/b", { name: "New" }))
    box.add(at("/itineraries/a", { name: "New" }))
    await vi.waitFor(() => expect(sent).toEqual(["/itineraries/a"]))
    expect(dropped).toHaveBeenCalledOnce()
    expect(dropped.mock.calls[0][1]).toMatchObject({ status: 402, code: "plan_required" })
    expect(box.pending()).toEqual([])
  })

  test.each([false, true])("a place picked on the landing page opens as a trip, once (slow connection: %s)", async (slow) => {
    const { STARTERS } = await load("starter")
    const { starterTrip } = await load("starter-trips")
    for (const to of Object.keys(STARTERS)) {
      for (const lang of ["en", "zh", "es"]) {
        const trip = Trip.parse(starterTrip(to, lang))
        expect(trip.days.flatMap((d) => d.placeIds)).toEqual(trip.places.map((p) => p.id))
        expect(trip.places.length).toBe(6)
      }
    }

    sessionStorage.setItem("skyhop:starter", "kyoto")
    const { library, sent, done } = await open([blank("a", { name: "Mine" })], null, slow)
    expect(library.getTrip()).toMatchObject({ name: "Kyoto, Japan", days: [{ name: "Day 1" }, { name: "Day 2" }], display: { view: "days" } })
    expect(library.getTrip().places).toHaveLength(6)
    expect(library.getLibrary().items).toMatchObject([{ name: "Mine" }, { name: "Kyoto, Japan", placeCount: 6 }])
    await done(1)
    expect(lines(sent)).toEqual(["POST /itineraries"])
    expect(sessionStorage.getItem("skyhop:starter")).toBeNull()
    expect((await load("starter")).isWelcome()).toBe(true)
  })

  test("picking it again opens the trip they already have", async () => {
    sessionStorage.setItem("skyhop:starter", "kyoto")
    const { library, sent, done } = await open([blank("a", { name: "Mine" }), blank("b", { name: "Kyoto, Japan" })])
    expect(library.getLibrary().currentId).toBe("b")
    await done(1)
    expect(lines(sent)).toEqual(["PATCH /me/settings"])
  })

  test("a new itinerary takes the place of a blank one", async () => {
    const { library, sent } = await open([blank("a")])
    library.createItinerary("Japan")
    const { currentId, items } = library.getLibrary()
    expect(items.at(-1)).toMatchObject({ id: currentId, name: "Japan" })
    await vi.waitFor(() => expect(lines(sent)).toEqual(["POST /itineraries", "DELETE /itineraries/a"]))
    expect(library.getLibrary().items.map((i: { name: string }) => i.name)).toEqual(["Japan"])
  })

  test("but not one that was named, changed, or filled on another device", async () => {
    const { isBlank } = await load("library")
    expect(isBlank(blank("a"))).toBe(true)
    // Also with the colors from before they changed.
    const colors = ["#3b82f6", "#f59e0b", "#10b981"]
    expect(isBlank(blank("a", { categories: FIRST_CATEGORIES.map((c, i) => ({ ...c, color: colors[i] })) }))).toBe(true)
    // And with the names from before.
    const names = ["Destinations", "Places to Stay", "Places to Eat"]
    expect(isBlank(blank("a", { categories: FIRST_CATEGORIES.map((c, i) => ({ ...c, name: names[i] })) }))).toBe(true)
    expect(isBlank(blank("a", { name: "Japan" }))).toBe(false)
    expect(isBlank(blank("a", { budget: { amount: 2000, currency: "USD" } }))).toBe(false)
    expect(isBlank(blank("a", { categories: [{ ...FIRST_CATEGORIES[0], name: "Sights" }, ...FIRST_CATEGORIES.slice(1)] }))).toBe(false)

    vi.resetModules()
    const trips = [blank("a")]
    const { library, sent } = await open(trips)
    trips[0] = { ...trips[0], places: OLD_TRIP.places as FullItinerary["places"] }
    library.createItinerary("Japan")
    await new Promise((r) => setTimeout(r, 50))
    expect(lines(sent)).toEqual(["POST /itineraries"])
    expect(library.getLibrary().items).toHaveLength(2)
  })

  test("deleting the last itinerary opens a fresh unnamed one", async () => {
    const { library, sent } = await open([blank("a", { name: "Japan" })])
    expect(await library.deleteItinerary()).toBe(true)
    const { currentId, items } = library.getLibrary()
    expect(items).toEqual([{ id: currentId, name: null, placeCount: 0 }])
    expect(library.isBlank(library.getTrip())).toBe(true)
    expect(library.getTrip().display).toEqual(FIRST_DISPLAY)
    await vi.waitFor(() => expect(lines(sent)).toEqual(["DELETE /itineraries/a", "POST /itineraries"]))
  })

  test("what someone else changed shows, without loading anything when nothing did", async () => {
    const trips = [blank("a", { name: "Japan" }), blank("b")]
    const { library } = await open(trips)
    const got: string[] = []
    const answer = fetch
    vi.stubGlobal("fetch", async (url: string, init: { method: string }) => {
      if (init.method === "GET") got.push(url)
      return answer(url, init)
    })
    expect(await library.catchUp("a")).toBe(true)
    expect(got).toEqual(["/api/itineraries/a/version"])
    trips[0] = { ...trips[0], places: OLD_TRIP.places as FullItinerary["places"], updatedAt: "2026-01-02T00:00:00.000Z" }
    library.setDisplay({ view: "days" })
    // Something here still has to be saved, so that goes first.
    expect(await library.catchUp("a")).toBe(true)
    expect(library.getTrip().places).toEqual([])
    await vi.waitFor(async () => {
      await library.catchUp("a")
      expect(library.getTrip().places).toHaveLength(2)
    }, 3000)
    expect(library.getTrip().display.view).toBe("days") // stays as it is here

    // One that's gone makes room for another. Offline is said, to ask less often.
    trips.shift()
    await library.catchUp("a")
    expect(library.getTrip().id).toBe("b")
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")))
    expect(await library.catchUp("b")).toBe(false)
  })

  test("a name given while the page catches up stays in the list", async () => {
    const trips = [blank("a", { name: "Japan" })]
    const { library, sent } = await open(trips)
    trips[0] = { ...trips[0], updatedAt: "2026-01-02T00:00:00.000Z" } // changed on another device
    const answer = fetch
    vi.stubGlobal("fetch", async (url: string, init: { method: string }) => {
      if (init.method === "GET" && url === "/api/itineraries/a") library.renameItinerary("Kyoto")
      return answer(url, init)
    })
    await library.refresh()
    expect(library.getTrip()).toMatchObject({ name: "Kyoto", updatedAt: trips[0].updatedAt })
    expect(library.nameOf(library.getLibrary())).toBe("Kyoto")
    await vi.waitFor(() => expect(lines(sent)).toEqual(["PATCH /itineraries/a"]))
  })

  test("new sections start folded, and the others stay as they were", async () => {
    const { library, sent, done } = await open([blank("a", { display: { ...FIRST_DISPLAY, collapsedCategories: ["stays", "deleted-long-ago"] } })])
    const { actions } = await load("store")
    const category = actions.addCategory("Bars", "#ef4444")
    const day = actions.addDay("Day 1", "")
    expect(library.getTrip().display).toMatchObject({ collapsedCategories: ["stays", category.id], collapsedDays: [day.id] })
    await done(4)
    expect(sent).toMatchObject([
      { method: "POST", path: "/itineraries/a/categories" },
      { method: "PATCH", path: "/itineraries/a", body: { display: { collapsedCategories: ["stays", category.id] } } },
      { method: "POST", path: "/itineraries/a/days" },
      { method: "PATCH", path: "/itineraries/a", body: { display: { collapsedDays: [day.id] } } },
    ])
  })

  test("a budget, a name and what a place costs are each sent once", async () => {
    const { library, sent, done } = await open([blank("a", { places: OLD_TRIP.places as FullItinerary["places"] })])
    const { actions } = await load("store")
    const budget = { amount: 2000, currency: "USD" }
    const cost = { amount: 20, currency: "USD", estimate: true }
    actions.setBudget(budget)
    actions.setTripName(" Japan ")
    actions.updatePlace("p1", { cost })
    expect(library.getTrip()).toMatchObject({ name: "Japan", budget, places: [{ id: "p1", cost }, { id: "p2" }] })
    expect(library.nameOf(library.getLibrary())).toBe("Japan")
    actions.updatePlace("p1", { cost: undefined })
    actions.setBudget(null)
    expect(library.getTrip().budget).toBeUndefined()
    expect(library.getTrip().places[0]).not.toHaveProperty("cost")
    await done(5)
    expect(sent.map((c) => c.body)).toEqual([{ budget }, { name: "Japan" }, { cost }, { cost: null }, { budget: null }])
  })

  test("the language is the account's, and a new choice is saved to it", async () => {
    storage.setItem("skyhop:language", "en")
    const { library, sent, done } = await open([blank("a")], "zh")
    const { getLang } = await load("i18n")
    expect(getLang()).toBe("zh")
    expect(storage.getItem("skyhop:language")).toBe("zh")
    expect(library.nameOf(library.getLibrary())).toBe("我的行程")
    expect(library.getLibrary().items[0].name).toBeNull()

    library.chooseLang("en")
    expect(storage.getItem("skyhop:language")).toBe("en")
    expect(library.nameOf(library.getLibrary())).toBe("My itinerary")
    await done(1)
    expect(sent).toEqual([{ method: "PATCH", path: "/me/settings", body: { language: "en" } }])
  })

  test("the server's errors are explained in the language", async () => {
    const { ApiRequestError, errorText } = await load("api")
    const { categoryName, setLang } = await load("i18n")
    const error = new ApiRequestError(422, "limit_reached", "An itinerary can have up to 2000 places.")
    setLang("en")
    expect(errorText(error)).toBe("An itinerary can have up to 2000 places.")
    setLang("zh")
    expect(errorText(error)).toBe("數量已達上限。")
    expect(errorText(new Error("This itinerary was deleted."))).toBe("這個行程已被刪除。")
    // Categories saved while the Chinese was Simplified are still the app's own.
    expect(categoryName("酒店")).toBe("飯店")
    expect(categoryName("餐饮")).toBe("餐飲")
    setLang("es")
    expect(errorText(error)).toBe("No caben más.")
  })

  test("on Free, a paid host's trip uses Google Maps, and their own trip goes back to OpenStreetMap", async () => {
    vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", "a-key")
    const trips = [blank("host", { name: "Ours", maps: "google", ratings: true }), blank("mine", { name: "Mine", maps: "open", ratings: false })]
    const { library } = await open(trips, null, false, FREE)
    const google = (await load("google")) as { usesGoogle(): boolean; showsRatings(): boolean }
    expect([google.usesGoogle(), google.showsRatings()]).toEqual([true, true])
    expect(await library.openItinerary("mine")).toBe(true)
    expect([google.usesGoogle(), google.showsRatings()]).toEqual([false, false])
    expect(await library.openItinerary("host")).toBe(true)
    expect([google.usesGoogle(), google.showsRatings()]).toEqual([true, true])
    // Opening saves which trip is current; catching up waits until that's sent.
    trips[0] = { ...trips[0], maps: "open", ratings: false }
    await vi.waitFor(async () => {
      expect(await library.catchUp("host")).toBe(true)
      expect([google.usesGoogle(), google.showsRatings()]).toEqual([false, false])
    }, 3000)
  })
})
