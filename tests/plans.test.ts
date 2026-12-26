/** What each plan allows, and the ways around it someone might try. */
import { sql } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { subscription, usage } from "../server/db/schema.js"
import { forgetOld } from "../server/usage.js"
import type { ApiError } from "../shared/api.js"
import { aCategory, aDay, aPlace, contents, fullTrip, getMe, gone, list, makeApp, newItinerary, ok, PASSWORD, read, signUp, uid, type Person, type TestApp } from "./helpers.js"

let t: TestApp
let who: Person
beforeAll(async () => {
  t = await makeApp()
})
beforeEach(async () => {
  vi.stubEnv("GEMINI_API_KEY", "")
  vi.stubEnv("MONID_API_KEY", "")
  vi.stubEnv("SKYHOP_PLANS", "on")
  who = await signUp(t)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const give = (person: Person, plan: "plus" | "premium", endsAt: Date | null = null) =>
  t.db.insert(subscription).values({ userId: person.id, plan, endsAt, endedAt: null }).onConflictDoUpdate({ target: subscription.userId, set: { plan, endsAt, endedAt: null } })
const QUESTION = { question: "Where do locals eat?", language: "en", trip: { places: [], days: [] } }
/** The status, once the whole answer has come. */
const ask = async (person: Person, headers?: Record<string, string>) => {
  const res = await person.send("POST", "/chat", QUESTION, headers)
  await res.text()
  return res.status
}
const needsPlan = async (answer: Promise<Response>) => {
  const res = await answer
  expect(res.status).toBe(402)
  expect(((await res.json()) as ApiError).error.code).toBe("plan_required")
}
const isFull = async (answer: Promise<Response>) => {
  const res = await answer
  expect(res.status).toBe(422)
  expect(((await res.json()) as ApiError).error.code).toBe("limit_reached")
}
/** Has already asked this often this month. */
const used = (person: Person, count: number) => t.db.insert(usage).values({ key: `sky:${person.id}`, period: new Date().toISOString().slice(0, 7), count, userId: person.id })

/** Every way to change a trip. */
const changes = (id: string): [method: string, url: string, body?: unknown][] => [
  ["POST", "/itineraries", { id: uid(), name: "New" }],
  ["PATCH", `/itineraries/${id}`, { name: "Changed" }],
  ["PUT", `/itineraries/${id}/trip`, { ...fullTrip(), places: [], days: [] }],
  ["POST", `/itineraries/${id}/categories`, aCategory()],
  ["PATCH", `/itineraries/${id}/categories/stays`, { name: "Changed" }],
  ["DELETE", `/itineraries/${id}/categories/stays`],
  ["POST", `/itineraries/${id}/places`, { place: aPlace() }],
  ["PATCH", `/itineraries/${id}/places/z-temple`, { notes: "Changed" }],
  ["DELETE", `/itineraries/${id}/places/z-temple`],
  ["POST", `/itineraries/${id}/days`, aDay()],
  ["PATCH", `/itineraries/${id}/days/d9`, { name: "Changed" }],
  ["DELETE", `/itineraries/${id}/days/d9`],
  ["PUT", `/itineraries/${id}/days/d9/stops/k-plain`],
  ["DELETE", `/itineraries/${id}/days/d9/stops/z-temple`],
  ["PUT", `/itineraries/${id}/days/d9/stops`, { placeIds: [] }],
  ["PUT", `/itineraries/${id}/days/d9/route`, { placeIds: [], legs: [] }],
]

describe("Google Maps", () => {
  test("is only for plans that pay for it: Free gets OpenStreetMap, without ratings and photos", async () => {
    expect((await getMe(who)).access).toMatchObject({ plan: "free", maps: "open", ratings: false })
    await give(who, "plus")
    expect((await getMe(who)).access).toMatchObject({ plan: "plus", maps: "google", ratings: true })
    await give(who, "premium")
    expect((await getMe(who)).access).toMatchObject({ plan: "premium", maps: "google", ratings: true })
    // Ended: back to what Free has.
    await give(who, "premium", new Date(Date.now() - 1000))
    expect((await getMe(who)).access).toMatchObject({ plan: "free", maps: "open", ratings: false })
  })

  test("nothing a request says changes it", async () => {
    await who.send("PATCH", "/me/settings", { maps: "google", ratings: true, access: { maps: "google", ratings: true } })
    expect((await getMe(who)).access).toMatchObject({ maps: "open", ratings: false })
  })
})

describe("before the plans start", () => {
  test.each(["", "off", " OFF ", "false"])("everyone can save and ask: %o", async (value) => {
    vi.stubEnv("SKYHOP_PLANS", value)
    await newItinerary(who, fullTrip())
    expect(await ask(who)).toBe(200)
    expect((await getMe(who)).access).toEqual({ plan: null, endsAt: null, renewsAt: null, paid: false, trips: 100, people: 5, maps: "google", ratings: true, sky: { max: 30, left: 29, per: "day" }, mustConfirm: false, graceUntil: null })
  })

  test("a typing mistake turns them on, not off", async () => {
    vi.stubEnv("SKYHOP_PLANS", "onn")
    expect((await getMe(who)).access.plan).toBe("free")
  })
})

describe("saving", () => {
  /** Every way to change a trip that's there. */
  const inside = (id: string) => changes(id).slice(1)

  test("Free keeps one trip on the server, and is refused a second", async () => {
    expect((await getMe(who)).access).toMatchObject({ plan: "free", trips: 1, people: 0 })
    for (const at of inside("").keys()) {
      const { id } = await newItinerary(who, fullTrip())
      const [method, url, body] = inside(id)[at]
      expect((await who.send(method, url, body)).status, `${method} ${url}`).toBeLessThan(300)
      await ok(who.del(`/itineraries/${id}`))
    }
    const first = { id: uid(), name: "Kept" }
    await ok(who.post("/itineraries", first), 201)
    await isFull(who.post("/itineraries", { id: uid(), name: "One more" }))
    // The same one again is no second one.
    await ok(who.post("/itineraries", first))
    expect((await list(who)).itineraries).toMatchObject([{ id: first.id, name: "Kept" }])
    expect((await list(who)).itineraries[0].readOnly).toBeUndefined()
    // With that one gone, there's room again.
    await ok(who.del(`/itineraries/${first.id}`))
    await ok(who.post("/itineraries", { id: uid(), name: "Next" }), 201)
  })

  test("back on Free with several trips, only the oldest can be changed, and all can be read and deleted", async () => {
    await give(who, "plus")
    const { id: oldest } = await newItinerary(who, fullTrip())
    const { id: newer } = await newItinerary(who, fullTrip())
    await t.db.delete(subscription)
    for (const [method, url, body] of inside(newer)) await needsPlan(who.send(method, url, body))
    // Other ways to write the same address, or to disguise the request.
    for (const url of [`/itineraries/${newer}/`, `/itineraries//${newer}`, `/itineraries/${newer}?_method=GET`]) expect((await who.patch(url, { name: "Changed" })).status).not.toBe(200)
    await needsPlan(who.send("PATCH", `/itineraries/${newer}`, { name: "Changed" }, { "X-HTTP-Method-Override": "GET" }))
    expect(await read(who, newer)).toMatchObject({ name: "Trip" })
    expect(contents(await read(who, newer))).toEqual(fullTrip())
    // Which tab it's left on is theirs, like a setting. Along with a name it isn't.
    await ok(who.patch(`/itineraries/${newer}`, { display: { view: "days" } }))
    await needsPlan(who.patch(`/itineraries/${newer}`, { display: { view: "places" }, name: "Changed" }))
    expect((await read(who, newer)).display.view).toBe("days")
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[oldest, undefined], [newer, true]])

    await ok(who.patch(`/itineraries/${oldest}`, { name: "Changed" }))
    await ok(who.post(`/itineraries/${oldest}/places`, { place: aPlace() }), 201)
    // No more while there's one or more.
    await isFull(who.post("/itineraries", { id: uid(), name: "New" }))
    // With the oldest gone, the next one is it.
    await ok(who.del(`/itineraries/${oldest}`))
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[newer, undefined]])
    await ok(who.patch(`/itineraries/${newer}`, { name: "Changed" }))
    await isFull(who.post("/itineraries", { id: uid(), name: "New" }))
    await ok(who.del(`/itineraries/${newer}`))
    await ok(who.post("/itineraries", { id: uid(), name: "New" }), 201)
  })

  test("on Free, a shared trip stays editable before an older private one", async () => {
    const guest = await signUp(t)
    await give(who, "plus")
    const { id: oldest } = await newItinerary(who, fullTrip())
    const { id: newer } = await newItinerary(who, fullTrip())
    await gone(who.post("/invitations", { itineraryId: newer, email: guest.email }))
    await gone(guest.post(`/invitations/${newer}/accept`, {}))
    await t.db.delete(subscription)
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[oldest, true], [newer, undefined]])
    await ok(who.patch(`/itineraries/${newer}`, { name: "Ours" }))
    await needsPlan(who.patch(`/itineraries/${oldest}`, { name: "Mine" }))
    expect((await list(guest)).itineraries[0]).toMatchObject({ id: newer, role: "guest" })
    expect((await list(guest)).itineraries[0].readOnly).toBeUndefined()
    await ok(guest.patch(`/itineraries/${newer}`, { name: "Still ours" }))
  })

  test("the host chooses which trip stays editable, and an empty choice goes back to the default", async () => {
    await give(who, "plus")
    const { id: oldest } = await newItinerary(who, fullTrip())
    const { id: newer } = await newItinerary(who, fullTrip())
    await t.db.delete(subscription)
    const before = (await ok<{ updatedAt: string; readOnly?: true }>(who.get(`/itineraries/${newer}/version`)))
    expect(before.readOnly).toBe(true)
    expect(await ok(who.put("/me/kept-trips", { ids: [newer] }))).toEqual({ ids: [newer] })
    expect((await list(who)).keptTripIds).toEqual([newer])
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[oldest, true], [newer, undefined]])
    const after = await ok<{ updatedAt: string; readOnly?: true }>(who.get(`/itineraries/${newer}/version`))
    expect(after.readOnly).toBeUndefined()
    expect(after.updatedAt > before.updatedAt).toBe(true)
    await ok(who.patch(`/itineraries/${newer}`, { name: "Kept" }))
    await needsPlan(who.patch(`/itineraries/${oldest}`, { name: "Not kept" }))
    expect(await ok(who.put("/me/kept-trips", { ids: [] }))).toEqual({ ids: [] })
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[oldest, undefined], [newer, true]])
  })

  test("can't keep someone else's trip, or more than the plan allows", async () => {
    const other = await signUp(t)
    const { id: theirs } = await newItinerary(other, fullTrip())
    await give(who, "plus")
    const { id: mine } = await newItinerary(who, fullTrip())
    const { id: also } = await newItinerary(who, fullTrip())
    await t.db.delete(subscription)
    expect((await who.put("/me/kept-trips", { ids: [theirs] })).status).toBe(404)
    expect((await who.put("/me/kept-trips", { ids: [mine, also] })).status).toBe(400)
    expect((await list(who)).keptTripIds).toEqual([])
  })

  test("for 14 days after a paid plan ends, every trip stays editable, then Free keeps one", async () => {
    const guest = await signUp(t)
    await give(who, "plus")
    const { id: oldest } = await newItinerary(who, fullTrip())
    const { id: newer } = await newItinerary(who, fullTrip())
    await gone(who.post("/invitations", { itineraryId: newer, email: guest.email }))
    await gone(guest.post(`/invitations/${newer}/accept`, {}))
    const ended = new Date()
    await t.db.update(subscription).set({ endedAt: ended, polarId: null, endsAt: ended, renewsAt: null }).where(sql`${subscription.userId} = ${who.id}`)
    const during = await getMe(who)
    expect(during.access.plan).toBe("free")
    expect(during.access.trips).toBe(1)
    expect(during.access.graceUntil).not.toBeNull()
    expect(Math.abs(Date.parse(during.access.graceUntil!) - ended.getTime() - 14 * 86_400_000)).toBeLessThan(2000)
    expect((await list(who)).itineraries.map((i) => i.readOnly)).toEqual([undefined, undefined])
    await ok(who.patch(`/itineraries/${oldest}`, { name: "During grace" }))
    await ok(guest.patch(`/itineraries/${newer}`, { name: "Guests too" }))
    await isFull(who.post("/itineraries", { id: uid(), name: "One more" }))
    await t.db.update(subscription).set({ endedAt: new Date(Date.now() - 15 * 86_400_000) }).where(sql`${subscription.userId} = ${who.id}`)
    expect((await getMe(who)).access.graceUntil).toBeNull()
    expect((await list(who)).itineraries.map((i) => [i.id, i.readOnly])).toEqual([[oldest, true], [newer, undefined]])
    expect((await ok<{ readOnly?: true }>(guest.get(`/itineraries/${newer}/version`))).readOnly).toBeUndefined()
    expect((await ok<{ readOnly?: true }>(who.get(`/itineraries/${oldest}/version`))).readOnly).toBe(true)
    await needsPlan(who.patch(`/itineraries/${oldest}`, { name: "After" }))
    await ok(guest.patch(`/itineraries/${newer}`, { name: "Still shared" }))
    // Reading and deleting still work, and so does a PATCH of only the view.
    expect(await read(who, oldest)).toMatchObject({ name: "During grace" })
    await ok(who.patch(`/itineraries/${oldest}`, { display: { view: "days" } }))
  })

  test.each(["plus", "premium"] as const)("%s can change everything", async (plan) => {
    await give(who, plan)
    for (const at of changes("").keys()) {
      const { id } = await newItinerary(who, fullTrip())
      const [method, url, body] = changes(id)[at]
      expect((await who.send(method, url, body)).status, `${method} ${url}`).toBeLessThan(300)
    }
  })
})

describe("planning together", () => {
  const invite = (host: Person, id: string, guest: Person) => host.post("/invitations", { itineraryId: id, email: guest.email })
  const accept = (guest: Person, id: string) => guest.post(`/invitations/${id}/accept`, {})
  const codeFor = async (host: Person, id: string) => (await ok<{ code: string }>(host.post("/invitations/code", { itineraryId: id }))).code
  const join = (guest: Person, code: string) => guest.post("/invitations/code/join", { code })
  const addPlace = (person: Person, id: string) => person.post(`/itineraries/${id}/places`, { place: aPlace({ id: uid() }) })

  test("guests are free: anyone joins a trip whose host has a plan, and changes it", async () => {
    const [host, invited, coded] = [await signUp(t), await signUp(t), await signUp(t)]
    await give(host, "plus")
    const { id } = await newItinerary(host, fullTrip())
    const code = await codeFor(host, id)
    await gone(invite(host, id, invited))
    await gone(accept(invited, id))
    expect(await ok<{ id: string }>(coded.post("/invitations/code/look", { code }))).toMatchObject({ id })
    await gone(join(coded, code))
    for (const guest of [invited, coded]) {
      expect((await getMe(guest)).access.plan).toBe("free")
      await ok(addPlace(guest, id), 201)
      await ok(guest.patch(`/itineraries/${id}`, { name: "Ours" }))
      expect((await list(guest)).itineraries).toMatchObject([{ id, role: "guest" }])
      expect((await list(guest)).itineraries[0].readOnly).toBeUndefined()
      await ok(guest.post(`/itineraries/${id}/here`, {}))
    }
    // A trip they joined isn't their one trip.
    await ok(invited.post("/itineraries", { id: uid(), name: "Mine" }), 201)
    await isFull(invited.post("/itineraries", { id: uid(), name: "One more" }))
    expect((await list(invited)).itineraries.map((i) => i.readOnly)).toEqual([undefined, undefined])
  })

  test("Free can't host: no invitations, no code, no looking people up", async () => {
    const friend = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    await needsPlan(invite(who, id, friend))
    await needsPlan(who.post("/invitations/code", { itineraryId: id }))
    await needsPlan(who.post("/invitations/find", { email: friend.email }))
    expect((await ok<{ invitations: unknown[] }>(friend.get("/invitations"))).invitations).toEqual([])
    expect((await list(who)).itineraries[0].role).toBeUndefined()
    // Someone else's trip is no more there for it.
    const { id: theirs } = await newItinerary(friend, fullTrip())
    await needsPlan(invite(who, theirs, friend))
  })

  test("anyone can decline, and nobody has to pay to stop sharing", async () => {
    const [host, friend] = [await signUp(t), await signUp(t)]
    await give(host, "plus")
    const { id } = await newItinerary(host, fullTrip())
    await gone(invite(host, id, friend))
    const waiting = async () => (await ok<{ invitations: unknown[] }>(friend.get("/invitations"))).invitations
    expect(await waiting()).toHaveLength(1)
    await gone(friend.del(`/invitations/${id}`))
    expect(await waiting()).toEqual([])
    // It's not theirs here, but the plan isn't why.
    expect((await friend.del(`/itineraries/${id}/people`)).status).toBe(404)
    await gone(invite(host, id, friend))
    await gone(accept(friend, id))
    await t.db.delete(subscription)
    await gone(host.del(`/itineraries/${id}/people`))
    expect((await list(friend)).itineraries).toEqual([])
  })

  test("when a host is back on Free, nobody new gets in, and it goes on as the host's one trip only if it's that one", async () => {
    const [host, guest, late, stranger] = [await signUp(t), await signUp(t), await signUp(t), await signUp(t)]
    await give(host, "premium")
    const { id: oldest } = await newItinerary(host, fullTrip())
    const { id: newer } = await newItinerary(host, fullTrip())
    const codes = [await codeFor(host, oldest), await codeFor(host, newer)]
    for (const id of [oldest, newer]) {
      await gone(invite(host, id, guest))
      await gone(accept(guest, id))
      await gone(invite(host, id, late))
    }
    await t.db.delete(subscription)

    // The guest stays in both, and goes on changing the one that the host's plan keeps.
    await ok(addPlace(guest, oldest), 201)
    await ok(addPlace(host, oldest), 201)
    await needsPlan(addPlace(guest, newer))
    await needsPlan(addPlace(host, newer))
    expect((await read(guest, newer)).places).toEqual(fullTrip().places)
    expect((await list(guest)).itineraries.map((i) => [i.id, i.role, i.readOnly])).toEqual([[oldest, "guest", undefined], [newer, "guest", true]])
    // Paying themselves doesn't change whose trip it is.
    await give(guest, "premium")
    await needsPlan(addPlace(guest, newer))

    for (const [at, id] of [oldest, newer].entries()) {
      await needsPlan(invite(host, id, stranger))
      await needsPlan(host.post("/invitations/code", { itineraryId: id }))
      await isFull(accept(late, id))
      await isFull(join(stranger, codes[at]))
    }
    expect((await list(late)).itineraries).toEqual([])
    expect((await list(stranger)).itineraries).toEqual([])
    // And they get in again once the host pays.
    await give(host, "plus")
    await gone(accept(late, newer))
    await ok(addPlace(late, newer), 201)
  })

  test("Plus hosts 5 people and Premium 10, and going back to Plus removes nobody", async () => {
    const host = await signUp(t)
    await give(host, "plus")
    const { id } = await newItinerary(host, fullTrip())
    expect((await getMe(host)).access.people).toBe(5)
    const guests: Person[] = []
    const add = async () => {
      guests.push(await signUp(t))
      return invite(host, id, guests.at(-1)!)
    }
    for (let i = 1; i < 5; i++) await gone(add())
    await isFull(add())
    const code = await codeFor(host, id)
    await isFull(join(guests.at(-1)!, code))

    await give(host, "premium")
    expect((await getMe(host)).access.people).toBe(10)
    await gone(join(guests[4], code))
    for (let i = 6; i < 10; i++) await gone(add())
    await isFull(add())
    for (const guest of guests.slice(0, 7)) await gone(accept(guest, id))
    const people = async () => (await ok<{ people: { isInvited?: true }[] }>(host.post(`/itineraries/${id}/here`, {}))).people
    expect(await people()).toHaveLength(10)

    // Back on Plus with 10: everyone stays and goes on, but nobody gets in, not even with an invitation from before.
    await give(host, "plus")
    expect(await people()).toHaveLength(10)
    await ok(addPlace(guests[0], id), 201)
    await isFull(accept(guests[8], id))
    await isFull(add())
    await isFull(join(guests.at(-1)!, code))
    // Until it's back to 5.
    for (const guest of guests.slice(0, 5)) await ok(guest.del(`/itineraries/${id}`))
    await gone(guests[7].del(`/invitations/${id}`))
    expect(await people()).toHaveLength(4)
    await gone(accept(guests[8], id))
    await gone(add())
    await isFull(add())
  })
})

describe("on any plan", () => {
  test("settings and the profile work on Free", async () => {
    await ok(who.patch("/me/settings", { language: "es" }))
    expect((await ok<{ access: object }>(who.patch("/me", { name: "Ann" }))).access).toMatchObject({ plan: "free" })
  })
})

describe("getting a plan", () => {
  test("nothing someone sends gives them one", async () => {
    const more = { plan: "premium", access: { plan: "premium", trips: 100, people: 10 }, subscription: { plan: "premium" }, endsAt: null, trips: 100, people: 10 }
    await who.patch("/me", { name: "A", ...more })
    await who.patch("/me/settings", { language: "en", ...more })
    await who.post("/auth/update-user", { name: "A", ...more })
    const sneaky = await signUp(t)
    await sneaky.post("/auth/sign-up/email", { name: "A", email: `${uid()}@example.com`, password: PASSWORD, ...more })
    for (const person of [who, sneaky]) {
      expect((await getMe(person)).access).toMatchObject({ plan: "free", trips: 1, people: 0 })
      await ok(person.post("/itineraries", { id: uid(), name: "New", ...more }), 201)
      await isFull(person.post("/itineraries", { id: uid(), name: "One more", ...more }))
    }
    expect((await t.db.select().from(subscription)).filter((s) => [who.id, sneaky.id].includes(s.userId))).toEqual([])
  })

  test("one person's plan does nothing for another", async () => {
    await give(who, "premium")
    const other = await signUp(t)
    await ok(other.post("/itineraries", { id: uid(), name: "New", userId: who.id }), 201)
    await isFull(other.post("/itineraries", { id: uid(), name: "One more", userId: who.id }))
    expect((await list(who)).itineraries).toEqual([])
  })

  test("ends at its time, at once", async () => {
    const endsAt = new Date(Date.now() + 60_000)
    await give(who, "premium", endsAt)
    expect((await getMe(who)).access).toEqual({ plan: "premium", endsAt: endsAt.toISOString(), renewsAt: null, paid: false, trips: 100, people: 10, maps: "google", ratings: true, sky: null, mustConfirm: false, graceUntil: null })
    await give(who, "premium", new Date(Date.now() - 1000))
    expect((await getMe(who)).access).toMatchObject({ plan: "free", endsAt: null, trips: 1, people: 0 })
    await ok(who.post("/itineraries", { id: uid(), name: "New" }), 201)
    await isFull(who.post("/itineraries", { id: uid(), name: "One more" }))
  })

  test("the database only knows the plans there are", async () => {
    await expect(t.db.execute(sql`insert into subscription (user_id, plan) values (${who.id}, 'gold')`)).rejects.toThrow()
  })
})

describe("asking Sky", () => {
  test("Free gets one try", async () => {
    expect((await getMe(who)).access.sky).toEqual({ max: 1, left: 1, per: "once" })
    expect(await ask(who)).toBe(200)
    expect(await ask(who)).toBe(402)
    expect((await getMe(who)).access.sky).toEqual({ max: 1, left: 0, per: "once" })
  })

  test("asking many times at once doesn't get more", async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => ask(who)))
    expect(answers.filter((status) => status === 200)).toHaveLength(1)
  })

  test("a new account with the same inbox doesn't get another try", async () => {
    const name = uid().slice(0, 8)
    const first = await signUp(t, `ann.${name}@gmail.com`)
    expect(await ask(first)).toBe(200)
    await ok(first.post("/auth/delete-user", { password: PASSWORD }))
    for (const email of [`ann.${name}@gmail.com`, `an.n${name}+2@gmail.com`, `ann${name}@googlemail.com`]) expect(await ask(await signUp(t, email)), email).toBe(402)
    // Whose it was can't be read from what's kept.
    const kept = await t.db.select().from(usage)
    expect(JSON.stringify(kept)).not.toContain(name)
    expect(kept.filter((u) => u.key.startsWith("sky-try:")).every((u) => u.userId === null)).toBe(true)
  })

  test("many accounts from one network don't get a try each", async () => {
    const statuses = []
    for (let i = 0; i < 7; i++) statuses.push(await ask(await signUp(t), { "X-Forwarded-For": `2001:db8:1:2::${i + 1}` }))
    expect(statuses).toEqual([200, 200, 200, 200, 200, 422, 422])
    // Being turned away for that didn't use up their own try, and other networks still work.
    expect(await ask(await signUp(t), { "X-Forwarded-For": "2001:db8:1:3::1" })).toBe(200)
  })

  test("everyone who doesn't pay shares a limit for the day, and people who pay don't", async () => {
    await t.db.delete(usage).where(sql`${usage.key} = 'sky-unpaid'`)
    await t.db.insert(usage).values({ key: "sky-unpaid", period: new Date().toISOString().slice(0, 10), count: 200 })
    expect(await ask(who)).toBe(422)
    const other = await signUp(t)
    await give(other, "plus")
    expect(await ask(other)).toBe(200)
    // It didn't use up their own try.
    await t.db.delete(usage).where(sql`${usage.key} = 'sky-unpaid'`)
    expect(await ask(who)).toBe(200)
  })

  test("before the plans start, one network can't ask without end either", async () => {
    vi.stubEnv("SKYHOP_PLANS", "")
    const from = { "X-Forwarded-For": "2001:db8:9:9::1" }
    const statuses = []
    for (let i = 0; i < 3; i++) {
      const person = await signUp(t)
      statuses.push(...(await Promise.all(Array.from({ length: 25 }, () => ask(person, from)))))
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(60)
  })

  test("Vercel's address counts, not one the visitor makes up", async () => {
    const statuses = []
    for (let i = 0; i < 6; i++) statuses.push(await ask(await signUp(t), { "X-Vercel-Forwarded-For": "198.51.100.7", "X-Forwarded-For": `203.0.113.${i}` }))
    expect(statuses.at(-1)).toBe(422)
  })

  test("Plus stops at its limit, and starts again the next month", async () => {
    await give(who, "plus")
    await used(who, 99)
    expect(await Promise.all([ask(who), ask(who), ask(who)]).then((all) => all.sort())).toEqual([200, 422, 422])
    expect((await getMe(who)).access.sky).toEqual({ max: 100, left: 0, per: "month" })
    // Saving goes on.
    await newItinerary(who)
    // What was asked in another month doesn't count.
    const next = await signUp(t)
    await give(next, "plus")
    await t.db.insert(usage).values({ key: `sky:${next.id}`, period: "2026-01", count: 100, userId: next.id })
    expect(await ask(next)).toBe(200)
  })

  test("a program on Premium stops after a day's worth", async () => {
    await give(who, "premium")
    await t.db.insert(usage).values({ key: `sky-day:${who.id}`, period: new Date().toISOString().slice(0, 10), count: 199, userId: who.id })
    expect([await ask(who), await ask(who)]).toEqual([200, 422])
  })

  test("Premium has no limit, but a program is slowed down", async () => {
    await give(who, "premium")
    await used(who, 5000)
    for (let i = 0; i < 60; i++) expect(await ask(who)).toBe(200)
    expect(await ask(who)).toBe(422)
    expect((await getMe(who)).access.sky).toBeNull()
  })

  test("a try isn't used up when Sky fails, but is when they leave early", async () => {
    vi.stubEnv("GEMINI_API_KEY", "x")
    vi.stubEnv("MONID_API_KEY", "x")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", async () => new Response("", { status: 400 }))
    expect(await ask(who)).toBe(200)
    expect((await getMe(who)).access.sky?.left).toBe(1)
    vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) => new Promise((_, fail) => signal?.addEventListener("abort", () => fail(signal.reason as Error))))
    const res = await who.post("/chat", QUESTION)
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect((await getMe(who)).access.sky?.left).toBe(0)
  })

  test("nothing is counted while Sky isn't set up, or for a question that's refused", async () => {
    vi.stubEnv("VERCEL", "1")
    expect(await ask(who)).toBe(503)
    vi.stubEnv("VERCEL", "")
    expect((await who.post("/chat", { ...QUESTION, language: "fr" })).status).toBe(400)
    expect((await getMe(who)).access.sky?.left).toBe(1)
  })
})

test("old counts go, and a free try is remembered for a year", async () => {
  await t.db.delete(usage)
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
  await t.db.insert(usage).values([
    { key: "a", period: "2026-01", count: 1, at: ago(70) },
    { key: "b", period: "2026-02", count: 1, at: ago(30) },
    { key: "c", period: "once", count: 1, at: ago(300) },
    { key: "d", period: "once", count: 1, at: ago(400) },
  ])
  await forgetOld(t.db)
  expect((await t.db.select().from(usage)).map((u) => u.key).sort()).toEqual(["b", "c"])
})

