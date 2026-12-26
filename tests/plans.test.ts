/** What each plan allows, and the ways around it someone might try. */
import { sql } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { subscription, usage } from "../server/db/schema.js"
import { forgetOld } from "../server/usage.js"
import type { ApiError } from "../shared/api.js"
import { aCategory, aDay, aPlace, contents, fullTrip, getMe, list, makeApp, newItinerary, ok, PASSWORD, read, signUp, uid, type Person, type TestApp } from "./helpers.js"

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
  t.db.insert(subscription).values({ userId: person.id, plan, endsAt }).onConflictDoUpdate({ target: subscription.userId, set: { plan, endsAt } })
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
    expect((await getMe(who)).access).toEqual({ plan: null, endsAt: null, renewsAt: null, paid: false, saves: true, maps: "google", ratings: true, sky: { max: 30, left: 29, per: "day" }, mustConfirm: false })
  })

  test("a typing mistake turns them on, not off", async () => {
    vi.stubEnv("SKYHOP_PLANS", "onn")
    expect((await getMe(who)).access.plan).toBe("free")
  })
})

describe("saving", () => {
  test("Free can't change anything, but can read and delete what was saved before", async () => {
    await give(who, "plus")
    const { id } = await newItinerary(who, fullTrip())
    await t.db.delete(subscription)
    for (const [method, url, body] of changes(id)) await needsPlan(who.send(method, url, body))
    // Other ways to write the same address, or to disguise the request.
    for (const url of [`/itineraries/${id}/`, `/itineraries//${id}`, `/itineraries/${id}?_method=GET`]) expect((await who.patch(url, { name: "Changed" })).status).not.toBe(200)
    await needsPlan(who.send("PATCH", `/itineraries/${id}`, { name: "Changed" }, { "X-HTTP-Method-Override": "GET" }))
    expect(await read(who, id)).toMatchObject({ name: "Trip" })
    expect(contents(await read(who, id))).toEqual(fullTrip())
    expect((await list(who)).itineraries).toHaveLength(1)
    expect((await who.del(`/itineraries/${id}`)).status).toBe(200)
    expect((await list(who)).itineraries).toHaveLength(0)
  })

  test.each(["plus", "premium"] as const)("%s can change everything", async (plan) => {
    await give(who, plan)
    for (const at of changes("").keys()) {
      const { id } = await newItinerary(who, fullTrip())
      const [method, url, body] = changes(id)[at]
      expect((await who.send(method, url, body)).status, `${method} ${url}`).toBeLessThan(300)
    }
  })

  test("Free can't invite or join, but can decline", async () => {
    const [host, friend] = [await signUp(t), await signUp(t)]
    await give(host, "plus")
    const { id } = await newItinerary(host, fullTrip())
    const { code } = await ok<{ code: string }>(host.post("/invitations/code", { itineraryId: id }))
    expect((await host.post("/invitations", { itineraryId: id, email: friend.email })).status).toBe(204)
    await needsPlan(friend.post(`/invitations/${id}/accept`, {}))
    await needsPlan(friend.post("/invitations/code/look", { code }))
    await needsPlan(friend.post("/invitations/code/join", { code }))
    await needsPlan(friend.post("/invitations", { itineraryId: id, email: who.email }))
    await needsPlan(friend.post("/invitations/code", { itineraryId: id }))
    await needsPlan(friend.post("/invitations/find", { email: who.email }))
    const waiting = async () => (await ok<{ invitations: unknown[] }>(friend.get("/invitations"))).invitations
    expect(await waiting()).toHaveLength(1)
    expect((await friend.del(`/invitations/${id}`)).status).toBe(204)
    // Nobody has to pay to get others out of their trip. It's not theirs here, but the plan isn't why.
    expect((await friend.del(`/itineraries/${id}/people`)).status).toBe(404)
    expect(await waiting()).toEqual([])
    expect((await list(friend)).itineraries).toEqual([])
  })

  test("settings and the profile work on Free", async () => {
    await ok(who.patch("/me/settings", { language: "es" }))
    expect((await ok<{ access: object }>(who.patch("/me", { name: "Ann" }))).access).toMatchObject({ plan: "free" })
  })
})

describe("getting a plan", () => {
  test("nothing someone sends gives them one", async () => {
    const more = { plan: "premium", access: { plan: "premium", saves: true }, subscription: { plan: "premium" }, endsAt: null, saves: true }
    await who.patch("/me", { name: "A", ...more })
    await who.patch("/me/settings", { language: "en", ...more })
    await who.post("/auth/update-user", { name: "A", ...more })
    const sneaky = await signUp(t)
    await sneaky.post("/auth/sign-up/email", { name: "A", email: `${uid()}@example.com`, password: PASSWORD, ...more })
    for (const person of [who, sneaky]) {
      expect((await getMe(person)).access).toMatchObject({ plan: "free", saves: false })
      await needsPlan(person.post("/itineraries", { id: uid(), name: "New", ...more }))
    }
    expect((await t.db.select().from(subscription)).filter((s) => [who.id, sneaky.id].includes(s.userId))).toEqual([])
  })

  test("one person's plan does nothing for another", async () => {
    await give(who, "premium")
    const other = await signUp(t)
    await needsPlan(other.post("/itineraries", { id: uid(), name: "New", userId: who.id }))
  })

  test("ends at its time, at once", async () => {
    const endsAt = new Date(Date.now() + 60_000)
    await give(who, "premium", endsAt)
    expect((await getMe(who)).access).toEqual({ plan: "premium", endsAt: endsAt.toISOString(), renewsAt: null, paid: false, saves: true, maps: "google", ratings: true, sky: null, mustConfirm: false })
    await give(who, "premium", new Date(Date.now() - 1000))
    expect((await getMe(who)).access).toMatchObject({ plan: "free", endsAt: null, saves: false })
    await needsPlan(who.post("/itineraries", { id: uid(), name: "New" }))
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

