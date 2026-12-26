/** Paying through Polar: what gives someone a plan, what ends it, and what must not. Polar itself is a stand-in here. */
import { createHmac, randomBytes } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { subscription } from "../server/db/schema.js"
import type { Access, Config, PageLink } from "../shared/api.js"
import { browser, getMe, makeApp, newItinerary, ok, PASSWORD, refused, signUp, uid, type Person, type TestApp } from "./helpers.js"

const KEY = randomBytes(24)
const DAY = 86_400_000
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString()

let t: TestApp
let who: Person
/** What Polar says each person pays for. */
let paying: Map<string, object[]>
let orders: Map<string, object>
let asked: { method: string; path: string; host: string; body: Record<string, unknown> | null; auth: string | null }[]
let down = false
type Counted = { event: string; distinct_id: string; properties: Record<string, unknown> }
let counted: Counted[] = []

beforeAll(async () => {
  t = await makeApp()
})
beforeEach(async () => {
  vi.stubEnv("SKYHOP_PLANS", "on")
  vi.stubEnv("POLAR_ACCESS_TOKEN", "token-for-tests")
  vi.stubEnv("POLAR_WEBHOOK_SECRET", `whsec_${KEY.toString("base64")}`)
  vi.stubEnv("POLAR_ENVIRONMENT", "sandbox")
  vi.stubEnv("VERCEL_ENV", "")
  vi.spyOn(console, "error").mockImplementation(() => {})
  paying = new Map()
  orders = new Map()
  asked = []
  down = false
  counted = []
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const { host, pathname } = new URL(url)
    if (host === "eu.i.posthog.com") return counted.push(JSON.parse(init.body as string) as Counted), new Response()
    const method = init.method ?? "GET"
    asked.push({ method, host, path: pathname, body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null, auth: new Headers(init.headers).get("Authorization") })
    if (down) return new Response("private details", { status: 500 })
    if (pathname === "/v1/customers/") {
      const { external_id, email } = asked.at(-1)!.body as { external_id: string; email: string }
      if (email.endsWith("@taken.example")) return Response.json({ error: "PolarRequestValidationError" }, { status: 422 })
      paying.set(external_id, [])
      return Response.json({ id: uid() }, { status: 201 })
    }
    if (pathname === "/v1/checkouts/") return Response.json({ url: "https://polar.test/checkout" }, { status: 201 })
    if (pathname === "/v1/customer-sessions/") return Response.json({ customer_portal_url: "https://polar.test/portal" }, { status: 201 })
    const orderId = /^\/v1\/orders\/([^/]+)$/.exec(pathname)?.[1]
    if (orderId) {
      const found = orders.get(orderId)
      return found ? Response.json(found) : Response.json({ error: "ResourceNotFound" }, { status: 404 })
    }
    const [, id, state] = /^\/v1\/customers\/external\/([^/]+)(\/state)?$/.exec(pathname) ?? []
    if (!paying.has(id)) return Response.json({ error: "ResourceNotFound" }, { status: 404 })
    if (method === "DELETE" && !state) return paying.delete(id), new Response(null, { status: 204 })
    return Response.json({ active_subscriptions: paying.get(id) })
  })
  who = await signUp(t)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const sub = (product: string | null, over: object = {}) => ({ id: uid(), external_product_id: product, current_period_end: inDays(30), cancel_at_period_end: false, ends_at: null, ...over })
type Signed = { key?: Buffer; at?: number; id?: string }
/** A message as Polar sends it: no cookie, no Origin. */
function message(data: object, { key = KEY, at = Date.now(), id = uid() }: Signed = {}, headers: Record<string, string> = {}, type = "customer.state_changed") {
  const body = JSON.stringify({ type, data })
  const seconds = String(Math.floor(at / 1000))
  const signature = `v1,${createHmac("sha256", key).update(`${id}.${seconds}.${body}`).digest("base64")}`
  return t.app.request("http://localhost/api/payments/webhook", {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": seconds, "webhook-signature": signature, ...headers },
  })
}
const access = async (person = who) => (await getMe(person)).access
const row = async () => (await t.db.select().from(subscription).where(eq(subscription.userId, who.id)))[0]

describe("Polar's messages", () => {
  test("a payment starts the plan, a cancellation ends it when it's paid until, and the end is the end", async () => {
    expect((await access()).plan).toBe("free")
    const renews = inDays(30)
    paying.set(who.id, [sub("plus-month", { current_period_end: renews })])
    expect((await message({ external_id: who.id })).status).toBe(202)
    expect(await access()).toMatchObject({ plan: "plus", trips: 100, people: 5, paid: true, endsAt: null, renewsAt: renews })
    await newItinerary(who)
    paying.set(who.id, [sub("plus-month", { cancel_at_period_end: true, ends_at: renews, current_period_end: renews })])
    await message({ customer: { external_id: who.id } })
    expect(await access()).toMatchObject({ plan: "plus", trips: 100, endsAt: renews, renewsAt: null })
    paying.set(who.id, [])
    await message({ external_id: who.id })
    expect(await access()).toMatchObject({ plan: "free", trips: 1, people: 0, paid: false })
  })

  test("each change of plan is counted once, however often Polar says so", async () => {
    vi.stubEnv("SKYHOP_POSTHOG_KEY", "phc_test")
    const code = (await getMe(who)).code
    const say = async (subs: object[]) => {
      paying.set(who.id, subs)
      await message({ external_id: who.id })
      await message({ external_id: who.id })
      return counted.splice(0).map((c) => [c.event, c.properties.plan, c.distinct_id === code])
    }
    const plus = sub("plus-month")
    expect(await say([plus])).toEqual([["plan started", "plus", true]])
    expect(await say([{ ...plus, current_period_end: inDays(60) }])).toEqual([])
    expect(await say([sub("premium-year")])).toEqual([["plan changed", "premium", true]])
    expect(await say([sub("premium-year", { cancel_at_period_end: true })])).toEqual([["plan cancelled", "premium", true]])
    expect(await say([])).toEqual([["plan ended", "free", true]])
  })
  test("what a message claims isn't believed", async () => {
    paying.set(who.id, [])
    await message({ external_id: who.id, active_subscriptions: [sub("premium-year")], plan: "premium" })
    expect((await access()).plan).toBe("free")
  })

  test("nobody else can send one", async () => {
    paying.set(who.id, [sub("premium-month")])
    const data = { external_id: who.id }
    await refused(message(data, { key: randomBytes(24) }), 403)
    await refused(message(data, { at: Date.now() - 10 * 60_000 }), 403)
    await refused(message(data, { at: Date.now() + 10 * 60_000 }), 403)
    await refused(message(data, {}, { "webhook-id": "another" }), 403)
    await refused(message(data, {}, { "webhook-signature": "" }), 403)
    await refused(message(data, {}, { "webhook-signature": "v1," }), 403)
    await refused(who.post("/payments/webhook", { data }), 403)
    expect(await row()).toBeUndefined()
  })

  test("nothing is accepted without a secret", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", "")
    await refused(message({ external_id: who.id }, { key: Buffer.alloc(0) }), 403)
  })

  test("the older way of signing works too", async () => {
    paying.set(who.id, [sub("plus-year")])
    expect((await message({ external_id: who.id }, { key: Buffer.from(process.env.POLAR_WEBHOOK_SECRET!) })).status).toBe(202)
    expect((await access()).plan).toBe("plus")
  })

  test("the best plan counts, and products we don't know give nothing", async () => {
    paying.set(who.id, [sub("plus-month"), sub("premium-year"), sub("gold-month")])
    await message({ external_id: who.id })
    expect((await access()).plan).toBe("premium")
    paying.set(who.id, [sub("gold-month"), sub(null), sub("premium-monthly")])
    await message({ external_id: who.id })
    expect((await access()).plan).toBe("free")
  })

  test("when Polar doesn't answer, nothing changes and it's asked to send it again", async () => {
    paying.set(who.id, [sub("plus-month")])
    await message({ external_id: who.id })
    down = true
    const answer = await message({ external_id: who.id })
    expect(answer.status).toBe(503)
    expect(await answer.text()).not.toContain("private")
    expect((await access()).plan).toBe("plus")
  })

  test("one about someone who isn't here is taken, so it isn't sent for ever", async () => {
    expect((await message({ external_id: uid() })).status).toBe(202)
    expect((await message({ external_id: null })).status).toBe(202)
    expect((await message({ id: "x" })).status).toBe(202)
  })

  test("a plan we gave someone stays", async () => {
    await t.db.insert(subscription).values({ userId: who.id, plan: "premium" })
    paying.set(who.id, [])
    await message({ external_id: who.id })
    expect(await access()).toMatchObject({ plan: "premium", paid: false })
  })
})

describe("when a message never comes", () => {
  const late = (days: number) => t.db.insert(subscription).values({ userId: who.id, plan: "plus", polarId: "x", renewsAt: new Date(Date.now() - days * DAY) })

  test("a renewal is asked about", async () => {
    await late(1)
    paying.set(who.id, [sub("plus-month")])
    expect(await access()).toMatchObject({ plan: "plus" })
    expect((await row()).renewsAt!.getTime()).toBeGreaterThan(Date.now())
  })

  test("a plan that wasn't renewed ends", async () => {
    await late(1)
    paying.set(who.id, [])
    expect((await access()).plan).toBe("free")
  })

  test("and also when Polar can't be reached, a few days later", async () => {
    await late(1)
    down = true
    expect((await access()).plan).toBe("plus")
    await t.db.update(subscription).set({ renewsAt: new Date(Date.now() - 4 * DAY) }).where(eq(subscription.userId, who.id))
    expect((await access()).plan).toBe("free")
    expect((await access()).trips).toBe(1)
  })
})

describe("buying", () => {
  test("goes to a page for that plan, for the person who's logged in", async () => {
    const more = { external_customer_id: "someone-else", prices: { "plus-year": [{ price_amount: 1 }] }, discount_id: "x", success_url: "https://evil.example" }
    expect(await ok<PageLink>(who.post("/payments/checkout", { plan: "plus", every: "year", ...more }))).toEqual({ url: "https://polar.test/checkout" })
    const { host, body, auth } = asked.at(-1)!
    expect(host).toBe("sandbox-api.polar.sh")
    expect(auth).toBe("Bearer token-for-tests")
    expect(body).toEqual({
      external_products: ["plus-year"],
      external_customer_id: who.id,
      success_url: "http://localhost/app?paid",
      return_url: "http://localhost/app",
    })
    // Polar has to know whose it is before they pay: on its page they'd only be an email address.
    const [before, page] = ["/v1/customers/", "/v1/checkouts/"].map((path) => asked.findIndex((a) => a.path === path))
    expect(asked[before].body).toEqual({ external_id: who.id, email: who.email, name: "Test person" })
    expect(before).toBeLessThan(page)
    // Opening the page, or coming back from it, isn't paying.
    expect(await ok<Access>(who.post("/payments/check", {}))).toMatchObject({ plan: "free", trips: 1 })
  })

  test("nobody pays with an address another customer has, as the plan would go to them", async () => {
    const second = await signUp(t, `${uid()}@taken.example`)
    await refused(second.post("/payments/checkout", { plan: "plus", every: "month" }), 409)
    expect(asked.some((a) => a.path === "/v1/checkouts/")).toBe(false)
  })

  test("someone Polar knows already isn't made again", async () => {
    paying.set(who.id, [])
    await ok(who.post("/payments/checkout", { plan: "plus", every: "month" }))
    expect(asked.some((a) => a.path === "/v1/customers/")).toBe(false)
  })

  test("someone who pays can't delete their account while payments aren't set up, or they'd go on paying", async () => {
    paying.set(who.id, [sub("plus-month")])
    await message({ external_id: who.id })
    vi.stubEnv("POLAR_ACCESS_TOKEN", "")
    expect((await who.post("/auth/delete-user", { password: PASSWORD })).ok).toBe(false)
    expect((await access()).plan).toBe("plus")
  })

  test("someone who pays already changes that plan instead of buying a second one", async () => {
    paying.set(who.id, [sub("plus-month")])
    expect(await ok<PageLink>(who.post("/payments/checkout", { plan: "premium", every: "month" }))).toEqual({ url: "https://polar.test/portal" })
    expect(asked.some((a) => a.path === "/v1/checkouts/")).toBe(false)
  })

  test("looking right after paying doesn't wait for the message", async () => {
    paying.set(who.id, [sub("premium-year")])
    expect(await ok<Access>(who.post("/payments/check", {}))).toMatchObject({ plan: "premium", trips: 100, people: 10, paid: true, sky: null })
  })

  test.each([{ plan: "free", every: "month" }, { plan: "plus", every: "day" }, { plan: "gold", every: "month" }, {}])("refuses %o", async (body) => {
    await refused(who.post("/payments/checkout", body), 400)
  })

  test("the portal is only ever their own", async () => {
    await ok(who.post("/payments/portal", { external_customer_id: "someone-else" }))
    expect(asked.at(-1)!.body).toEqual({ external_customer_id: who.id, return_url: "http://localhost/app?managed" })
  })

  test.each([
    ["the plans are off", { SKYHOP_PLANS: "" }],
    ["there's no token", { POLAR_ACCESS_TOKEN: "" }],
    ["there's no secret", { POLAR_WEBHOOK_SECRET: " " }],
    ["the environment is misspelled", { POLAR_ENVIRONMENT: "sandbx" }],
    ["test cards would work on the live site", { VERCEL_ENV: "production" }],
  ])("isn't possible when %s", async (_, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    expect((await ok<Config>(browser(t).get("/config"))).payments).toBe(false)
    await refused(who.post("/payments/checkout", { plan: "plus", every: "month" }), 503)
    expect(asked).toEqual([])
  })

  test("is possible otherwise", async () => {
    expect((await ok<Config>(browser(t).get("/config"))).payments).toBe(true)
  })

  test("a Trip Pass isn't sold, shown, or opened until Polar has the product", async () => {
    expect((await ok<Config>(browser(t).get("/config"))).tripPass).toBe(false)
    await refused(who.post("/payments/checkout", { pass: "trip" }), 503)
    expect(asked.some((a) => a.path === "/v1/checkouts/")).toBe(false)
  })

  test("with the product, checkout asks Polar for that Trip Pass and never for a price from the browser", async () => {
    vi.stubEnv("POLAR_TRIP_PASS_PRODUCT", "prod_trip")
    expect((await ok<Config>(browser(t).get("/config"))).tripPass).toBe(true)
    expect(await ok<PageLink>(who.post("/payments/checkout", { pass: "trip", products: ["other"], prices: { prod_trip: 1 } }))).toEqual({ url: "https://polar.test/checkout" })
    expect(asked.at(-1)!.body).toEqual({
      products: ["prod_trip"],
      external_customer_id: who.id,
      success_url: "http://localhost/app?paid",
      return_url: "http://localhost/app",
    })
  })

  test("someone who already pays can still buy a Trip Pass, instead of being sent to change the plan", async () => {
    vi.stubEnv("POLAR_TRIP_PASS_PRODUCT", "prod_trip")
    paying.set(who.id, [sub("plus-month")])
    expect(await ok<PageLink>(who.post("/payments/checkout", { pass: "trip" }))).toEqual({ url: "https://polar.test/checkout" })
    expect(asked.some((a) => a.path === "/v1/customer-sessions/")).toBe(false)
  })
})

describe("deleting an account", () => {
  test("stops the subscription first", async () => {
    paying.set(who.id, [sub("plus-month")])
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
    expect(paying.has(who.id)).toBe(false)
  })

  test("doesn't happen while it can't be stopped", async () => {
    paying.set(who.id, [sub("plus-month")])
    down = true
    expect((await who.post("/auth/delete-user", { password: PASSWORD })).status).toBe(503)
    down = false
    expect((await getMe(who)).user.id).toBe(who.id)
  })

  test("a wrong password stops nothing", async () => {
    paying.set(who.id, [sub("plus-month")])
    expect((await who.post("/auth/delete-user", { password: "not the password" })).status).toBe(400)
    expect(paying.has(who.id)).toBe(true)
  })

  test("works for someone who never paid", async () => {
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
  })
})

describe("a Trip Pass", () => {
  const PRODUCT = "prod_trip"
  const order = (id: string, over: object = {}) => ({
    id,
    paid: true,
    status: "paid",
    billing_reason: "purchase",
    created_at: new Date().toISOString(),
    product_id: PRODUCT,
    subscription_id: null,
    refunded_amount: 0,
    customer: { external_id: who.id },
    product: { id: PRODUCT, is_recurring: false },
    ...over,
  })
  const paid = (id: string, over: object = {}) => {
    orders.set(id, order(id, over))
    return message({ id, customer: { external_id: who.id } }, {}, {}, "order.paid")
  }

  beforeEach(() => {
    vi.stubEnv("POLAR_TRIP_PASS_PRODUCT", PRODUCT)
  })

  test("is granted once when the same paid order is sent twice", async () => {
    const id = uid()
    expect((await paid(id)).status).toBe(202)
    const first = await access()
    expect(first).toMatchObject({ plan: "plus", trips: 100, people: 5, paid: false, maps: "google" })
    expect(first.passEndsAt).toBeTruthy()
    const until = Date.parse(first.passEndsAt!)
    expect(until).toBeGreaterThan(Date.now() + 29 * DAY)
    expect(until).toBeLessThan(Date.now() + 31 * DAY)
    expect((await paid(id)).status).toBe(202)
    expect((await access()).passEndsAt).toBe(first.passEndsAt)
  })

  test("ends after 30 days, at the moment it is read", async () => {
    const id = uid()
    await paid(id)
    expect((await access()).plan).toBe("plus")
    const { tripPass } = await import("../server/db/schema.js")
    const { eq } = await import("drizzle-orm")
    await t.db.update(tripPass).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(tripPass.userId, who.id))
    expect(await access()).toMatchObject({ plan: "free", trips: 1, people: 0, passEndsAt: null, maps: "open" })
  })

  test("a second pass starts from when the first ends", async () => {
    await paid(uid())
    const first = Date.parse((await access()).passEndsAt!)
    await paid(uid())
    const second = Date.parse((await access()).passEndsAt!)
    expect(second - first).toBeGreaterThan(29 * DAY)
    expect(second - first).toBeLessThan(31 * DAY)
  })

  test("doesn't take Premium away, and a Plus subscriber keeps Plus after it ends", async () => {
    paying.set(who.id, [sub("premium-month")])
    await message({ external_id: who.id })
    await paid(uid())
    expect(await access()).toMatchObject({ plan: "premium", people: 10, paid: true })
    paying.set(who.id, [sub("plus-month")])
    await message({ external_id: who.id })
    expect(await access()).toMatchObject({ plan: "plus", people: 5, paid: true })
  })

  test("refunding an older pass doesn't shorten a later one", async () => {
    const first = uid()
    const second = uid()
    const earlier = new Date(Date.now() - 40 * DAY).toISOString()
    orders.set(first, order(first, { created_at: earlier }))
    await message({ id: first, customer: { external_id: who.id } }, {}, {}, "order.paid")
    await paid(second)
    const kept = (await access()).passEndsAt
    expect(kept).toBeTruthy()
    orders.set(first, order(first, { created_at: earlier, status: "refunded", refunded_amount: 2900 }))
    expect((await message({ id: first, customer: { external_id: who.id } }, {}, {}, "order.refunded")).status).toBe(202)
    expect((await access()).passEndsAt).toBe(kept)
    expect((await access()).plan).toBe("plus")
  })

  test("is revoked when Polar refunds the order", async () => {
    const id = uid()
    await paid(id)
    expect((await access()).plan).toBe("plus")
    orders.set(id, order(id, { status: "refunded", refunded_amount: 2900 }))
    expect((await message({ id, customer: { external_id: who.id } }, {}, {}, "order.refunded")).status).toBe(202)
    expect(await access()).toMatchObject({ plan: "free", passEndsAt: null, trips: 1 })
    // Paying again for the same order, as a replay, doesn't bring it back.
    orders.set(id, order(id))
    await paid(id)
    expect((await access()).plan).toBe("free")
  })

  test("what the message claims isn't believed: Polar's order is", async () => {
    const id = uid()
    orders.set(id, order(id, { product_id: "other", product: { id: "other", is_recurring: false } }))
    await message({ id, product_id: PRODUCT, paid: true, customer: { external_id: who.id } }, {}, {}, "order.paid")
    expect((await access()).plan).toBe("free")
  })

  test("a host with a pass can invite, like Plus", async () => {
    await paid(uid())
    const guest = await signUp(t)
    const { id } = await newItinerary(who)
    expect((await who.post("/invitations", { itineraryId: id, email: guest.email })).status).toBe(204)
  })
})
