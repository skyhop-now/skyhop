/** Fair-use cost: prices, the monthly cap, and that every answer including a leg is counted. */
import { sql } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { addCost, alertOf, capOf, costNanos, FAIR_USE, geminiNanos, mapsNanos, monthWindow, nanosOf, passWindow, warnOf } from "../server/cost.js"
import { skyCost, subscription } from "../server/db/schema.js"
import { SkyEvent } from "../shared/api.js"
import { getMe, makeApp, signUp, type Person, type TestApp } from "./helpers.js"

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

const give = (person: Person, plan: "plus" | "premium") =>
  t.db.insert(subscription).values({ userId: person.id, plan }).onConflictDoUpdate({ target: subscription.userId, set: { plan } })
const QUESTION = { question: "Where do locals eat?", language: "en" as const, trip: { places: [], days: [] } }
const month = () => new Date().toISOString().slice(0, 7)
const fill = (person: Person, dollars: number) =>
  t.db.insert(skyCost).values({ userId: person.id, period: month(), nanos: nanosOf(dollars) }).onConflictDoUpdate({
    target: [skyCost.userId, skyCost.period],
    set: { nanos: nanosOf(dollars) },
  })
const eventsOf = async (res: Response) => (await res.text()).trim().split("\n").map((line) => SkyEvent.parse(JSON.parse(line)))
const words = (events: SkyEvent[]) => events.flatMap((e) => (e.type === "answer" ? [e.text] : [])).join("")

describe("prices", () => {
  test("Gemini is cheaper until 2027, then doubles", () => {
    expect(geminiNanos(1_000_000, 1_000_000, new Date("2026-12-26T00:00:00Z"))).toBe(nanosOf(0.75 + 3.75))
    expect(geminiNanos(1_000_000, 1_000_000, new Date("2027-01-01T00:00:00Z"))).toBe(nanosOf(1.5 + 7.5))
  })

  test("Google uses list prices for what the code asks: free id search, Details, and a photo on a plan with ratings", () => {
    expect(mapsNanos(1, true)).toBe(nanosOf(0.02 + 0.007))
    expect(mapsNanos(1, false)).toBe(nanosOf(0.017))
    expect(mapsNanos(0, true)).toBe(0)
  })

  test("the caps and the warning follow the date, and Plus is three fifths of Premium", () => {
    expect(capOf("premium", new Date("2026-12-26T00:00:00Z"))).toBe(25.75)
    expect(capOf("premium", new Date("2027-01-01T00:00:00Z"))).toBe(28.95)
    expect(capOf("plus", new Date("2026-12-26T00:00:00Z"))).toBeCloseTo(25.75 * 0.6)
    expect(warnOf("premium")).toBe(14.5)
    expect(capOf("free")).toBeNull()
  })
})

describe("the monthly ceiling", () => {
  test("a sample answer adds the Google cost of the places it sends", async () => {
    await give(who, "premium")
    const events = await eventsOf(await who.post("/chat", QUESTION))
    const spots = events.flatMap((e) => (e.type === "spots" ? e.spots : []))
    expect(spots.length).toBeGreaterThan(0)
    expect(await costNanos(t.db, who.id)).toBe(mapsNanos(spots.length, true))
  })

  test("warns from $14.50, and at the cap Sky says so and when it starts again", async () => {
    await give(who, "premium")
    await fill(who, 14.5)
    expect((await getMe(who)).access.fairUse).toMatchObject({ warn: true, capped: false, resets: monthWindow().end.toISOString() })
    await fill(who, 25.75)
    expect((await getMe(who)).access.fairUse).toMatchObject({ warn: true, capped: true })
    const events = await eventsOf(await who.post("/chat", QUESTION))
    expect(events[0]).toEqual({ type: "start", sample: false })
    expect(words(events)).toMatch(/fair-use limit/)
    expect(words(events)).toContain(monthWindow().end.toISOString())
    expect(words(events)).not.toMatch(/January|December/)
    expect(events.at(-1)).toEqual({ type: "done" })
    // Asking at the cap doesn't add more cost, and doesn't call Gemini.
    expect(await costNanos(t.db, who.id)).toBe(nanosOf(25.75))
  })

  test("Plus keeps 100 questions, and also stops at its own cost cap", async () => {
    await give(who, "plus")
    expect((await getMe(who)).access.sky).toMatchObject({ max: 100, per: "month" })
    await fill(who, 25.75 * 0.6)
    const events = await eventsOf(await who.post("/chat", QUESTION))
    expect(words(events)).toMatch(/fair-use limit/)
    expect((await getMe(who)).access.sky?.left).toBe(100)
  })

  test("Free has no cost cap: its one question is the limit", async () => {
    expect((await getMe(who)).access.fairUse).toBeNull()
    await fill(who, 100)
    expect((await who.post("/chat", QUESTION)).status).toBe(200)
  })

  test("a cost from another month doesn't count", async () => {
    await give(who, "premium")
    await t.db.insert(skyCost).values({ userId: who.id, period: "2026-01", nanos: nanosOf(100) })
    expect((await getMe(who)).access.fairUse).toMatchObject({ warn: false, capped: false })
    expect((await who.post("/chat", QUESTION)).status).toBe(200)
  })

  test("the database refuses a negative cost and a period that isn't a month or a pass", async () => {
    await give(who, "premium")
    await expect(t.db.execute(sql`insert into sky_cost (user_id, period, nanos) values (${who.id}, ${month()}, -1)`)).rejects.toThrow()
    await expect(t.db.execute(sql`insert into sky_cost (user_id, period, nanos) values (${who.id}, 'soon', 1)`)).rejects.toThrow()
    await t.db.insert(skyCost).values({ userId: who.id, period: "pass:ord_abc-123", nanos: 1 })
  })

  test("a pass window is counted apart from the calendar month, and uses the Plus cap", async () => {
    await give(who, "plus")
    const start = new Date("2026-12-10T00:00:00Z")
    const end = new Date("2027-01-09T00:00:00Z")
    const pass = passWindow("ord_abc-123", start, end)
    await addCost(t.db, who.id, nanosOf(20), { plan: "plus", window: pass, now: start })
    expect(await costNanos(t.db, who.id, start, pass)).toBe(nanosOf(20))
    expect(await costNanos(t.db, who.id, start)).toBe(0)
    expect(capOf("plus", start)).toBeCloseTo(25.75 * FAIR_USE.plusOfPremium)
    expect((await getMe(who)).access.fairUse).toMatchObject({ warn: false, capped: false })
  })

  test("the internal margin is marked once when Plus or Premium first crosses it", async () => {
    expect(alertOf("plus")).toBe(5.75)
    expect(alertOf("premium")).toBe(9.5)
    expect(alertOf("free")).toBeNull()
    await give(who, "premium")
    await addCost(t.db, who.id, nanosOf(9.49), { plan: "premium" })
    const [before] = await t.db.select().from(skyCost).where(sql`${skyCost.userId} = ${who.id}`)
    expect(before.marginAlertedAt).toBeNull()
    await addCost(t.db, who.id, nanosOf(0.02), { plan: "premium" })
    const [after] = await t.db.select().from(skyCost).where(sql`${skyCost.userId} = ${who.id}`)
    expect(after.marginAlertedAt).toBeTruthy()
    const marked = after.marginAlertedAt
    await addCost(t.db, who.id, nanosOf(1), { plan: "premium" })
    const [again] = await t.db.select().from(skyCost).where(sql`${skyCost.userId} = ${who.id}`)
    expect(again.marginAlertedAt?.getTime()).toBe(marked?.getTime())
  })
})

describe("with keys", () => {
  const gemini = (answer: unknown, usage = { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50 }) => {
    const letters = JSON.stringify(answer)
    const lines = (letters.match(/[^]{1,7}/g) ?? []).map((text) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\r\n\r\n`)
    lines.push(`data: ${JSON.stringify({ usageMetadata: usage })}\r\n\r\n`)
    return new Response(lines.join(""))
  }
  const plan = {
    named: [],
    needsSearch: false,
    reply: "You don't need cash for that.",
    files: "",
    area: { name: "Osaka", lat: 34.69, lng: 135.5, radiusKm: 15, language: "ja" },
    add: { places: [], category: "" },
    more: { count: 0, kind: "food", day: 0, category: "" },
    wholeTrip: { days: 0, name: "", start: "", outline: [] },
    searches: [],
    current: false,
  }

  test("Gemini tokens of an answer are added at the current prices", async () => {
    await give(who, "premium")
    vi.stubEnv("GEMINI_API_KEY", "gemini-secret")
    vi.stubEnv("MONID_API_KEY", "monid-secret")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("googleapis")) return gemini(plan)
      return new Response("", { status: 400 })
    })
    const events = await eventsOf(await who.post("/chat", { ...QUESTION, question: "Do I need cash?" }))
    expect(words(events)).toContain("cash")
    expect(await costNanos(t.db, who.id)).toBe(geminiNanos(1000, 250))
  })

  test("a leg still finishes after the cap, and only the next new question is refused", async () => {
    await give(who, "premium")
    vi.stubEnv("GEMINI_API_KEY", "gemini-secret")
    vi.stubEnv("MONID_API_KEY", "monid-secret")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const base = {
      named: [],
      needsSearch: false,
      reply: "",
      files: "",
      area: { name: "Osaka", lat: 34.69, lng: 135.5, radiusKm: 15, language: "ja" },
      add: { places: [], category: "" },
      more: { count: 0, kind: "food", day: 0, category: "" },
      wholeTrip: { days: 0, name: "", start: "", outline: [] },
      searches: [],
      current: false,
    }
    const answers = [
      gemini({ ...base, use: [{ tool: "bestRoute", ref: "d1" }] }),
      gemini({ ...base, reply: "Now 56 minutes." }),
    ]
    vi.stubGlobal("fetch", async (url: string) => (String(url).includes("googleapis") ? (answers.shift() ?? new Response("", { status: 400 })) : new Response("", { status: 400 })))
    const trip = {
      name: "Osaka",
      places: [],
      days: [{ id: "d1", name: "Day 1", date: "2027-04-06", stops: [], stopIds: [] }],
      categories: [],
    }
    const screen = { view: "days" as const, dayId: "d1", categoryId: null, placeId: null, areas: [], hotels: [] }
    const first = await eventsOf(await who.post("/chat", { question: "Best route for day 1", language: "en", trip, screen }))
    const use = first.find((e): e is Extract<SkyEvent, { type: "use" }> => e.type === "use")
    expect(use?.next).toBeTruthy()
    await fill(who, 30)
    const before = await costNanos(t.db, who.id)
    const leg = await eventsOf(await who.post("/chat", { question: "Best route for day 1", language: "en", trip, screen, went: { ...use!.next!, files: "", said: "", results: [{ tool: "bestRoute", result: '{"travelMinutes":56}' }] } }))
    expect(words(leg)).toBe("Now 56 minutes.")
    expect(await costNanos(t.db, who.id)).toBeGreaterThan(before)
    const again = await eventsOf(await who.post("/chat", { question: "Best route for day 1", language: "en", trip, screen }))
    expect(words(again)).toMatch(/fair-use limit/)
  })
})

test("adding cost is safe to do twice for the same month", async () => {
  await addCost(t.db, who.id, 100)
  await addCost(t.db, who.id, 50)
  expect(await costNanos(t.db, who.id)).toBe(150)
})
