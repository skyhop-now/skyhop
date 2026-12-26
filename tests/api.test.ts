/** Every row of docs/api.md: that it works, that sending it twice is safe, and that what it did is there afterwards. */
import { sql } from "drizzle-orm"
import { beforeAll, describe, expect, test, vi } from "vitest"
import { FIRST_CATEGORIES, FIRST_DISPLAY, LIMITS, type Category, type Config, type Day, type FullItinerary, type ItinerarySummary, type Place, type Settings, type StayFilters } from "../shared/api.js"
import {
  aCategory, aDay, aLeg, aPlace, browser, contents, dayOf, fullTrip, getMe, gone, JPEG, list, makeApp, newItinerary, ok, PASSWORD, pause, PNG, read, refused,
  signUp, uid, WEBP, type Person, type TestApp,
} from "./helpers.js"

let t: TestApp
beforeAll(async () => {
  t = await makeApp()
})

/** Runs a change and checks that the itinerary's `updatedAt` moved forward. */
async function touches<T>(who: Person, id: string, change: () => Promise<T>): Promise<T> {
  const before = await read(who, id)
  await pause(5)
  const result = await change()
  const after = await read(who, id)
  expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt))
  expect(after.createdAt).toBe(before.createdAt)
  return result
}

describe("server", () => {
  test("GET /health", async () => {
    expect(await ok(browser(t).get("/health"))).toEqual({ ok: true })
  })

  test("GET /health fails when the tables were never made", async () => {
    const own = await makeApp()
    await own.db.execute(sql`drop table "user" cascade`)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await browser(own).get("/health")).status).toBe(500)
    log.mockRestore()
  })

  test("GET /config", async () => {
    const config = await ok<Config>(browser(t).get("/config"))
    expect(config).toEqual({ google: expect.any(Boolean), apple: expect.any(Boolean), passwordReset: expect.any(Boolean), macApp: true, payments: false, metrics: null, skyDisabled: false, mapsDisabled: false })
  })
})

describe("accounts", () => {
  test("signing up signs in, with an http-only cookie", async () => {
    const b = browser(t)
    const email = `${uid()}@example.com`
    const res = await b.post("/auth/sign-up/email", { name: "Ada", email, password: PASSWORD })
    expect(res.status).toBe(200)
    const cookies = res.headers.getSetCookie()
    expect(cookies.length).toBeGreaterThan(0)
    for (const line of cookies) expect(line).toMatch(/httponly/i)
    expect((await getMe(b)).user).toEqual({ id: expect.any(String), name: "Ada", email, image: null, publicId: expect.any(String) })
  })

  test("signing out, then in again", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const old = new Map(who.cookies)
    await ok(who.post("/auth/sign-out", {}))
    await refused(who.get("/me"), 401)
    // The old cookie is dead too, not only forgotten by this browser.
    const thief = browser(t)
    for (const [k, v] of old) thief.cookies.set(k, v)
    await refused(thief.get("/me"), 401)

    const other = browser(t)
    await ok(other.post("/auth/sign-in/email", { email: who.email.toUpperCase(), password: PASSWORD }))
    expect((await getMe(other)).user.id).toBe(who.id)
    expect((await read(other, id)).id).toBe(id)
  })

  test("a wrong password, an unknown email and an email already used are refused", async () => {
    const who = await signUp(t)
    const b = browser(t)
    expect((await b.post("/auth/sign-in/email", { email: who.email, password: "not the password" })).status).toBe(401)
    expect((await b.post("/auth/sign-in/email", { email: `${uid()}@example.com`, password: PASSWORD })).status).toBe(401)
    const again = await b.post("/auth/sign-up/email", { name: "Eve", email: who.email.toUpperCase(), password: "another password" })
    expect(again.status).toBeGreaterThanOrEqual(400)
    expect(again.status).toBeLessThan(500)
    await refused(b.get("/me"), 401)
    expect((await b.post("/auth/sign-up/email", { name: "Eve", email: `${uid()}@example.com`, password: "short" })).status).toBe(400)
  })

  test("a changed cookie isn't a session", async () => {
    const who = await signUp(t)
    const b = browser(t)
    for (const [k, v] of who.cookies) b.cookies.set(k, `${v[0] === "x" ? "y" : "x"}${v.slice(1)}`)
    await refused(b.get("/me"), 401)
  })

  test("deleting the account signs it out and frees the email", async () => {
    const who = await signUp(t)
    await newItinerary(who, fullTrip())
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
    await refused(who.get("/me"), 401)
    expect((await browser(t).post("/auth/sign-in/email", { email: who.email, password: PASSWORD })).status).toBe(401)
    const back = await signUp(t, who.email)
    expect(back.id).not.toBe(who.id)
  })

  test("deleting the account needs the right password", async () => {
    const who = await signUp(t)
    const res = await who.post("/auth/delete-user", { password: "not the password" })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
    expect((await getMe(who)).user.id).toBe(who.id)
  })
})

const FILTERS: StayFilters = { currency: "JPY", price: [0, 45000.5], rating: 8.5, stars: [3, 5], perks: ["Onsen", "Breakfast"], adults: 2, rooms: 1, sort: "near" }

describe("me", () => {
  test("GET /me", async () => {
    const who = await signUp(t)
    const me = await getMe(who)
    expect(me.user).toEqual({ id: who.id, name: "Test person", email: who.email, image: null, publicId: expect.any(String) })
    expect(me.settings).toMatchObject({ sidebarWidth: null, routeBikes: true, stayFilters: null, language: null })
  })

  test("PATCH /me", async () => {
    const who = await signUp(t)
    for (let i = 0; i < 2; i++) expect((await ok<{ user: object }>(who.patch("/me", { name: "  Grace  " }))).user).toMatchObject({ id: who.id, name: "Grace" })
    expect((await getMe(who)).user.name).toBe("Grace")
  })

  test("PATCH /me/settings keeps what isn't sent", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const other = await newItinerary(who)
    expect(await ok<Settings>(who.patch("/me/settings", { sidebarWidth: 420 }))).toMatchObject({ sidebarWidth: 420, routeBikes: true })
    await ok(who.patch("/me/settings", { routeBikes: false }))
    await ok(who.patch("/me/settings", { stayFilters: FILTERS }))
    await ok(who.patch("/me/settings", { language: "zh" }))
    const all: Settings = { currentItineraryId: id, sidebarWidth: 420, routeBikes: false, stayFilters: FILTERS, language: "zh" }
    for (let i = 0; i < 2; i++) expect(await ok<Settings>(who.patch("/me/settings", { currentItineraryId: id }))).toEqual(all)
    expect((await getMe(who)).settings).toEqual(all)
    expect((await list(who)).currentId).toBe(id)
    await ok(who.patch("/me/settings", { currentItineraryId: other.id }))
    expect((await list(who)).currentId).toBe(other.id)
    expect(await ok<Settings>(who.patch("/me/settings", {}))).toEqual({ ...all, currentItineraryId: other.id })
  })

  test("PUT, GET and DELETE /me/avatar", async () => {
    const who = await signUp(t)
    await refused(who.get("/me/avatar"), 404)
    for (const [type, data] of [["image/png", PNG], ["image/webp", WEBP], ["image/jpeg", JPEG]] as const) {
      for (let i = 0; i < 2; i++) {
        const { image } = await ok<{ image: string }>(who.send("PUT", "/me/avatar", data, { "Content-Type": type }))
        expect(image).toMatch(/^\/api\/me\/avatar/)
        expect((await getMe(who)).user.image).toBe(image)
        const res = await who.get(image.replace("/api", ""))
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toBe(type)
        expect(res.headers.get("cache-control")).toMatch(/private/)
        expect(Buffer.from(await res.arrayBuffer()).equals(data)).toBe(true)
        const etag = res.headers.get("etag")!
        expect(etag).toBeTruthy()
        expect((await who.get("/me/avatar", { "If-None-Match": etag })).status).toBe(304)
        expect((await who.get("/me/avatar", { "If-None-Match": '"old"' })).status).toBe(200)
      }
    }
    await gone(who.del("/me/avatar"))
    await gone(who.del("/me/avatar"))
    await refused(who.get("/me/avatar"), 404)
    expect((await getMe(who)).user.image).toBeNull()
  })

  test("an avatar is only its owner's", async () => {
    const [who, other] = [await signUp(t), await signUp(t)]
    await ok(who.send("PUT", "/me/avatar", PNG, { "Content-Type": "image/png" }))
    await refused(other.get("/me/avatar"), 404)
    await gone(other.del("/me/avatar"))
    expect((await who.get("/me/avatar")).status).toBe(200)
  })

  test("an avatar can be exactly 512 KB and no more", async () => {
    const who = await signUp(t)
    const sized = (size: number) => Buffer.concat([PNG, Buffer.alloc(size - PNG.length)])
    await ok(who.send("PUT", "/me/avatar", sized(LIMITS.avatarBytes), { "Content-Type": "image/png" }))
    await refused(who.send("PUT", "/me/avatar", sized(LIMITS.avatarBytes + 1), { "Content-Type": "image/png" }), 413)
    expect((await (await who.get("/me/avatar")).arrayBuffer()).byteLength).toBe(LIMITS.avatarBytes)
  })

  test("an avatar is judged by its content, not what it says it is", async () => {
    const who = await signUp(t)
    for (const bad of [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), Buffer.from("GIF89a\x01\x00\x01\x00"), Buffer.from("RIFF\x00\x00\x00\x00WAVEfmt "), Buffer.alloc(0), Buffer.from([0x89])]) {
      await refused(who.send("PUT", "/me/avatar", bad, { "Content-Type": "image/png" }), 400)
    }
    await refused(who.get("/me/avatar"), 404)
    // Mislabelled, but a real picture: it must never be served as something else.
    const res = await who.send("PUT", "/me/avatar", PNG, { "Content-Type": "text/html" })
    if (res.status === 200) expect((await who.get("/me/avatar")).headers.get("content-type")).toBe("image/png")
    else await refused(res, 400)
  })
})

describe("itineraries", () => {
  test("POST /itineraries, empty", async () => {
    const who = await signUp(t)
    const id = uid()
    const made = await ok<FullItinerary>(who.post("/itineraries", { id, name: null }), 201)
    expect(made).toEqual({ id, name: null, categories: FIRST_CATEGORIES, places: [], days: [], display: FIRST_DISPLAY, createdAt: expect.any(String), updatedAt: expect.any(String) })
    expect(new Date(made.createdAt).toISOString()).toBe(made.createdAt)
    expect(new Date(made.updatedAt).toISOString()).toBe(made.updatedAt)
    expect(await read(who, id)).toEqual(made)
    expect((await list(who)).currentId).toBe(id)
    expect((await getMe(who)).settings.currentItineraryId).toBe(id)
  })

  test("POST /itineraries again answers 200 and changes nothing", async () => {
    const who = await signUp(t)
    const made = await newItinerary(who, fullTrip())
    expect(await ok(who.post("/itineraries", { id: made.id, name: "Trip", trip: fullTrip() }))).toEqual(made)
    expect(await ok(who.post("/itineraries", { id: made.id, name: "Something else" }))).toEqual(made)
    expect(await read(who, made.id)).toEqual(made)
    expect((await list(who)).itineraries.filter((i) => i.id === made.id)).toHaveLength(1)
  })

  test("open: false leaves the current one open", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    await ok(who.post("/itineraries", { id: uid(), name: "Later", open: false }), 201)
    expect((await list(who)).currentId).toBe(id)
  })

  test("GET /itineraries is oldest first, with counts", async () => {
    const who = await signUp(t)
    const before = (await list(who)).itineraries.length
    const a = await newItinerary(who, fullTrip(), "zz-" + uid())
    await pause(5)
    const b = await newItinerary(who, undefined, "aa-" + uid())
    const { itineraries } = await list(who)
    expect(itineraries.slice(before)).toEqual([
      { id: a.id, name: "Trip", placeCount: 4, dayCount: 3, createdAt: a.createdAt, updatedAt: a.updatedAt },
      { id: b.id, name: "Trip", placeCount: 0, dayCount: 0, createdAt: b.createdAt, updatedAt: b.updatedAt },
    ])
    // Changing one doesn't move it.
    await ok(who.patch(`/itineraries/${a.id}`, { name: "Changed last" }))
    expect((await list(who)).itineraries.slice(before).map((i) => i.id)).toEqual([a.id, b.id])
  })

  test("a whole trip comes back exactly: POST, GET, PUT /trip", async () => {
    const who = await signUp(t)
    const made = await newItinerary(who, fullTrip())
    expect(contents(made)).toEqual(fullTrip())
    expect(contents(await read(who, made.id))).toEqual(fullTrip())

    const empty = await newItinerary(who)
    for (let i = 0; i < 2; i++) {
      const put = await touches(who, empty.id, () => ok<FullItinerary>(who.put(`/itineraries/${empty.id}/trip`, fullTrip())))
      expect(contents(put)).toEqual(fullTrip())
      expect(put).toMatchObject({ id: empty.id, name: "Trip" })
    }
    expect(contents(await read(who, empty.id))).toEqual(fullTrip())
  })

  test("PUT /trip replaces everything that was there", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    const next = { categories: [aCategory({ id: "stays", name: "Only one" })], places: [aPlace({ id: "a-ramen", categoryId: "stays" })], days: [], display: FIRST_DISPLAY }
    await ok(who.put(`/itineraries/${id}/trip`, next))
    expect(contents(await read(who, id))).toEqual(next)
    const nothing = { categories: [], places: [], days: [], display: FIRST_DISPLAY }
    await ok(who.put(`/itineraries/${id}/trip`, nothing))
    expect(contents(await read(who, id))).toEqual(nothing)
  })

  test("a refused PUT /trip keeps what was there", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    const trip = fullTrip()
    trip.days[2].placeIds = ["nowhere"]
    await refused(who.put(`/itineraries/${id}/trip`, trip), 400)
    expect(contents(await read(who, id))).toEqual(fullTrip())
  })

  test("one file imported into two itineraries stays two trips", async () => {
    const who = await signUp(t)
    const [a, b] = [await newItinerary(who, fullTrip()), await newItinerary(who, fullTrip())]
    await gone(who.del(`/itineraries/${a.id}/categories/stays`))
    await gone(who.del(`/itineraries/${a.id}/places/a-ramen`))
    await gone(who.del(`/itineraries/${a.id}/days/d1`))
    await ok(who.patch(`/itineraries/${a.id}/places/z-temple`, { name: "Changed" }))
    expect(contents(await read(who, b.id))).toEqual(fullTrip())
    // Another person can import the same file as well.
    const other = await signUp(t)
    expect(contents(await newItinerary(other, fullTrip()))).toEqual(fullTrip())
  })

  test("PATCH /itineraries/:id", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    const renamed = await touches(who, id, () => ok<ItinerarySummary>(who.patch(`/itineraries/${id}`, { name: "  Kyoto in April " })))
    expect(renamed).toEqual({ id, name: "Kyoto in April", placeCount: 4, dayCount: 3, createdAt: expect.any(String), updatedAt: expect.any(String) })
    for (let i = 0; i < 2; i++) await ok(who.patch(`/itineraries/${id}`, { display: { view: "stay", collapsedDays: [] } }))
    const after = await read(who, id)
    expect(after.name).toBe("Kyoto in April")
    expect(after.display).toEqual({ ...fullTrip().display, view: "stay", collapsedDays: [] })
    expect((await list(who)).itineraries.find((i) => i.id === id)?.name).toBe("Kyoto in April")
    await ok(who.patch(`/itineraries/${id}`, {}))
    expect(contents(await read(who, id))).toEqual(contents(after))
  })

  test("DELETE /itineraries/:id opens the neighbour of the open one", async () => {
    const who = await signUp(t)
    for (const { id } of (await list(who)).itineraries.slice(1)) await who.del(`/itineraries/${id}`)
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      ids.push((await newItinerary(who)).id)
      await pause(3)
    }
    // Only these four, whether or not an account starts with one.
    for (const { id } of (await list(who)).itineraries) if (!ids.includes(id)) await ok(who.del(`/itineraries/${id}`))
    const [a, b, c, d] = ids
    const open = (id: string) => ok(who.patch("/me/settings", { currentItineraryId: id }))
    const current = async () => (await list(who)).currentId

    await open(b)
    expect(await ok(who.del(`/itineraries/${a}`))).toEqual({ currentId: b })
    expect(await current()).toBe(b)
    expect(await ok(who.del(`/itineraries/${b}`))).toEqual({ currentId: c })
    expect(await current()).toBe(c)
    await open(d)
    expect(await ok(who.del(`/itineraries/${d}`))).toEqual({ currentId: c })
    expect(await current()).toBe(c)
    await refused(who.get(`/itineraries/${d}`), 404)
    // The last one can go too, and a new one opens as usual.
    for (let i = 0; i < 2; i++) expect(await ok(who.del(`/itineraries/${c}`))).toEqual({ currentId: null })
    expect(await list(who)).toEqual({ currentId: null, itineraries: [] })
    const fresh = await newItinerary(who)
    expect(await current()).toBe(fresh.id)
  })

  test("deleting an itinerary twice is safe", async () => {
    const who = await signUp(t)
    const [a, b] = [await newItinerary(who), await newItinerary(who)]
    await ok(who.del(`/itineraries/${a.id}`))
    const before = await list(who)
    for (const id of [a.id, uid(), "never.was"]) expect(await ok(who.del(`/itineraries/${id}`))).toEqual({ currentId: b.id })
    expect(await list(who)).toEqual(before)
  })
})

describe("categories", () => {
  test("POST, PATCH", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const url = `/itineraries/${id}/categories`
    const [first, second] = [aCategory({ id: "zz", name: " Museums " }), aCategory({ id: "aa" })]
    expect(await touches(who, id, () => ok(who.post(url, first), 201))).toEqual({ ...first, name: "Museums" })
    await ok(who.post(url, second), 201)
    // Again, even with something else in it: what's there stays.
    expect(await ok(who.post(url, { ...first, name: "Other" }))).toEqual({ ...first, name: "Museums" })
    expect((await read(who, id)).categories).toEqual([...FIRST_CATEGORIES, { ...first, name: "Museums" }, second])

    for (let i = 0; i < 2; i++) expect(await touches(who, id, () => ok<Category>(who.patch(`${url}/zz`, { color: "#ABCDEF" })))).toEqual({ id: "zz", name: "Museums", color: "#ABCDEF" })
    expect(await ok(who.patch(`${url}/zz`, { name: "Galleries" }))).toEqual({ id: "zz", name: "Galleries", color: "#ABCDEF" })
    expect(await ok(who.patch(`${url}/zz`, {}))).toEqual({ id: "zz", name: "Galleries", color: "#ABCDEF" })
    // Changing one doesn't move it.
    expect((await read(who, id)).categories.map((c) => c.id)).toEqual([...FIRST_CATEGORIES.map((c) => c.id), "zz", "aa"])
    await refused(who.patch(`${url}/nope`, { name: "x" }), 404)
  })

  test("DELETE takes its places, their stops and their legs", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    await touches(who, id, () => gone(who.del(`/itineraries/${id}/categories/stays`)))
    await gone(who.del(`/itineraries/${id}/categories/stays`))
    await gone(who.del(`/itineraries/${id}/categories/never-was`))
    const after = await read(who, id)
    expect(after.categories.map((c) => c.id)).toEqual(["destinations", "eat", "empty"])
    expect(after.places.map((p) => p.id)).toEqual(["z-temple", "a-ramen", "k-plain"])
    expect(after.days.map((d) => d.placeIds)).toEqual([["z-temple", "a-ramen"], ["a-ramen", "z-temple"], []])
    // Both of its legs went through the hotel.
    expect(after.days[0].legs ?? []).toEqual([])
  })
})

describe("places", () => {
  test("POST", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const url = `/itineraries/${id}/places`
    const [x, y] = [aDay({ id: "x" }), aDay({ id: "y" })]
    for (const d of [x, y]) await ok(who.post(`/itineraries/${id}/days`, d), 201)
    const [p, q] = [aPlace({ id: "z", notes: "Hi", meal: "lunch" }), aPlace({ id: "a" })]
    expect(await touches(who, id, () => ok(who.post(url, { place: p }), 201))).toEqual(p)
    expect(await ok(who.post(url, { place: q, dayIds: ["y", "x"] }), 201)).toEqual(q)
    expect(await ok(who.post(url, { place: { ...q, name: "Other" }, dayIds: ["y", "x"] }))).toEqual(q)
    const after = await read(who, id)
    expect(after.places).toEqual([p, q])
    expect(after.days.map((d) => d.placeIds)).toEqual([["a"], ["a"]])
    const r = aPlace()
    await ok(who.post(url, { place: r, dayIds: ["x", "x"] }), 201)
    expect((await dayOf(who, id, "x")).placeIds).toEqual(["a", r.id])
  })

  test("POST into a category that isn't there saves nothing", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    await ok(who.post(`/itineraries/${id}/days`, aDay({ id: "x" })), 201)
    await refused(who.post(`/itineraries/${id}/places`, { place: aPlace({ categoryId: "nope" }) }), 400, 404)
    expect((await read(who, id)).places).toEqual([])
  })

  test("POST onto a day deleted meanwhile keeps the place and its other days", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    await ok(who.post(`/itineraries/${id}/days`, aDay({ id: "x" })), 201)
    const [p, q] = [aPlace({ notes: "Hi" }), aPlace()]
    expect(await ok(who.post(`/itineraries/${id}/places`, { place: p, dayIds: ["nope", "x"] }), 201)).toEqual(p)
    await ok(who.post(`/itineraries/${id}/places`, { place: q, dayIds: ["nope"] }), 201)
    const after = await read(who, id)
    expect(after.places).toEqual([p, q])
    expect(after.days[0].placeIds).toEqual([p.id])
  })

  test("PATCH changes what's sent, and null clears", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    const url = `/itineraries/${id}/places/z-temple`
    const start = fullTrip().places[0]
    for (let i = 0; i < 2; i++) expect(await touches(who, id, () => ok<Place>(who.patch(url, { notes: "New", meal: "breakfast", categoryId: "eat" })))).toEqual({ ...start, notes: "New", meal: "breakfast", categoryId: "eat" })
    expect(await ok(who.patch(url, {}))).toEqual({ ...start, notes: "New", meal: "breakfast", categoryId: "eat" })
    await ok(who.patch(url, { name: "N", address: "A", lat: -1.5, lng: 2.25 }))
    const cleared = await ok<Place>(who.patch(url, { wikidata: null, googlePlaceId: null, website: null, meal: null, booking: null, cost: null, notes: null }))
    const bare = { id: "z-temple", name: "N", address: "A", lat: -1.5, lng: 2.25, categoryId: "eat", createdAt: start.createdAt }
    expect(cleared).toEqual(bare)
    const after = await read(who, id)
    expect(after.places).toEqual([bare, ...fullTrip().places.slice(1)])
    // Moving it to another category leaves its days alone.
    expect(after.days).toEqual(fullTrip().days)
    await refused(who.patch(url, { categoryId: "nope" }), 400, 404)
    await refused(who.patch(`/itineraries/${id}/places/nope`, { name: "x" }), 404)
    expect((await read(who, id)).places[0]).toEqual(bare)
  })

  test("DELETE takes it off every day", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    await touches(who, id, () => gone(who.del(`/itineraries/${id}/places/z-temple`)))
    await gone(who.del(`/itineraries/${id}/places/z-temple`))
    const after = await read(who, id)
    expect(after.places.map((p) => p.id)).toEqual(["m-hotel", "a-ramen", "k-plain"])
    expect(after.days.map((d) => d.placeIds)).toEqual([["m-hotel", "a-ramen"], ["a-ramen"], []])
    expect(after.days[0].legs).toEqual([fullTrip().days[0].legs![1]])
  })
})

describe("days", () => {
  test("POST, PATCH, DELETE", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, { ...fullTrip(), days: [] })
    const url = `/itineraries/${id}/days`
    const [z, a] = [aDay({ id: "z" }), aDay({ id: "a", date: "" })]
    expect(await touches(who, id, () => ok<Day>(who.post(url, z), 201))).toEqual({ ...z, placeIds: [] })
    expect(await ok(who.post(url, a), 201)).toEqual({ ...a, placeIds: [] })
    await ok(who.put(`${url}/z/stops/z-temple`))
    expect(await ok(who.post(url, { ...z, name: "Other" }))).toEqual({ ...z, placeIds: ["z-temple"] })
    expect((await read(who, id)).days).toEqual([{ ...z, placeIds: ["z-temple"] }, { ...a, placeIds: [] }])

    for (let i = 0; i < 2; i++) expect(await touches(who, id, () => ok(who.patch(`${url}/z`, { date: "" })))).toEqual({ ...z, date: "", placeIds: ["z-temple"] })
    expect(await ok(who.patch(`${url}/z`, { name: "Zed", date: "2028-02-29" }))).toEqual({ id: "z", name: "Zed", date: "2028-02-29", placeIds: ["z-temple"] })
    expect(await ok(who.patch(`${url}/z`, {}))).toEqual({ id: "z", name: "Zed", date: "2028-02-29", placeIds: ["z-temple"] })
    expect((await read(who, id)).days.map((d) => d.id)).toEqual(["z", "a"])
    await refused(who.patch(`${url}/nope`, { name: "x" }), 404)

    await touches(who, id, () => gone(who.del(`${url}/z`)))
    await gone(who.del(`${url}/z`))
    const after = await read(who, id)
    expect(after.days).toEqual([{ ...a, placeIds: [] }])
    expect(after.places).toEqual(fullTrip().places)
  })
})

describe("stops", () => {
  let who: Person
  let id: string
  let url: string
  beforeAll(async () => {
    who = await signUp(t)
  })
  const start = async () => {
    id = (await newItinerary(who, fullTrip())).id
    url = `/itineraries/${id}/days`
  }

  test("PUT adds to the end, once", async () => {
    await start()
    const added = await touches(who, id, () => ok<Day>(who.put(`${url}/d9/stops/k-plain`)))
    expect(added.placeIds).toEqual(["z-temple", "m-hotel", "a-ramen", "k-plain"])
    expect((await ok<Day>(who.put(`${url}/d9/stops/z-temple`))).placeIds).toEqual(added.placeIds)
    expect((await dayOf(who, id, "d9")).placeIds).toEqual(added.placeIds)
    // Legs that are still right stay.
    expect((await dayOf(who, id, "d9")).legs).toEqual(fullTrip().days[0].legs)
    await refused(who.put(`${url}/nope/stops/z-temple`), 404)
    await refused(who.put(`${url}/d9/stops/nope`), 404)
  })

  test("DELETE takes it off that day only", async () => {
    await start()
    await touches(who, id, () => gone(who.del(`${url}/d9/stops/z-temple`)))
    await gone(who.del(`${url}/d9/stops/z-temple`))
    const after = await read(who, id)
    expect(after.days.map((d) => d.placeIds)).toEqual([["m-hotel", "a-ramen"], ["a-ramen", "z-temple"], []])
    expect(after.places).toEqual(fullTrip().places)
    // Added back, it goes to the end.
    expect((await ok<Day>(who.put(`${url}/d9/stops/z-temple`))).placeIds).toEqual(["m-hotel", "a-ramen", "z-temple"])
  })

  test("PUT /stops sets the order and keeps stops it doesn't list, at the end", async () => {
    await start()
    for (const [placeIds, then] of [
      [["a-ramen", "z-temple", "m-hotel"], ["a-ramen", "z-temple", "m-hotel"]],
      [["k-plain", "z-temple"], ["k-plain", "z-temple", "a-ramen", "m-hotel"]],
      [[], ["k-plain", "z-temple", "a-ramen", "m-hotel"]],
    ]) {
      for (let i = 0; i < 2; i++) expect((await ok<Day>(who.put(`${url}/d9/stops`, { placeIds }))).placeIds).toEqual(then)
      expect((await dayOf(who, id, "d9")).placeIds).toEqual(then)
    }
    expect((await dayOf(who, id, "d1")).placeIds).toEqual(["a-ramen", "z-temple"])
    await touches(who, id, () => ok(who.put(`${url}/d9/stops`, { placeIds: ["z-temple"] })))
    await refused(who.put(`${url}/nope/stops`, { placeIds: [] }), 404)
    await refused(who.put(`${url}/d9/stops`, { placeIds: ["m-hotel", "nope"] }), 400, 404)
    expect((await dayOf(who, id, "d9")).placeIds).toEqual(["z-temple", "k-plain", "a-ramen", "m-hotel"])
  })

  test("PUT /route sets the order and how to travel", async () => {
    await start()
    await gone(who.del(`${url}/d9/stops/m-hotel`))
    const placeIds = ["a-ramen", "k-plain", "z-temple"]
    const legs = [
      { ...aLeg("a-ramen", "k-plain", 7.75), others: [{ mode: "transit" as const, minutes: 3 }] },
      { fromId: "k-plain", toId: "z-temple", minutes: 60, noTransit: true, steps: [{ mode: "ferry" as const, minutes: 60, line: "Ferry", from: "A", to: "B", toward: "C" }] },
    ]
    for (let i = 0; i < 2; i++) expect(await touches(who, id, () => ok<Day>(who.put(`${url}/d9/route`, { placeIds, legs })))).toEqual({ id: "d9", name: "Arrive", date: "2027-04-02", placeIds, legs })
    expect(await dayOf(who, id, "d9")).toEqual({ id: "d9", name: "Arrive", date: "2027-04-02", placeIds, legs })
    expect((await dayOf(who, id, "d1")).legs ?? []).toEqual([])
    await refused(who.put(`${url}/nope/route`, { placeIds: [], legs: [] }), 404)
    await refused(who.put(`${url}/d9/route`, { placeIds, legs: [aLeg("a-ramen", "nope")] }), 400, 404)
    await refused(who.put(`${url}/d9/route`, { placeIds: ["nope"], legs: [] }), 400, 404)
    expect(await dayOf(who, id, "d9")).toMatchObject({ placeIds, legs })
    await ok(who.put(`${url}/d9/route`, { placeIds: ["m-hotel"], legs: [] }))
    const after = await dayOf(who, id, "d9")
    expect(after.placeIds).toEqual(["m-hotel", ...placeIds])
    expect(after.legs ?? []).toEqual([])
  })
})
