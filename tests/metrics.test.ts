/** What PostHog is told, and what it must never be. PostHog itself is a stand-in here. */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import type { Config, Me, SkyEvent } from "../shared/api.js"
import { cleanUrl, nameOfChange } from "../src/lib/metrics-names.js"
import { browser, makeApp, ok, PASSWORD, uid, type Browser, type TestApp } from "./helpers.js"

type Sent = { api_key: string; event: string; distinct_id: string; properties: Record<string, unknown> }
let t: TestApp
let sent: Sent[]
let down = false
const US = { "X-Vercel-IP-Country": "US" }
const SPAIN = { "X-Vercel-IP-Country": "ES" }

beforeAll(async () => {
  t = await makeApp()
})
beforeEach(() => {
  vi.stubEnv("SKYHOP_POSTHOG_KEY", "phc_test")
  vi.stubEnv("VERCEL_ENV", "")
  vi.stubEnv("GEMINI_API_KEY", "")
  vi.stubEnv("MONID_API_KEY", "")
  sent = []
  down = false
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new URL(url).host).toBe("eu.i.posthog.com")
    if (down) throw new Error("offline")
    sent.push(JSON.parse(init.body as string) as Sent)
    return Response.json({ status: "Ok" })
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function join(headers: Record<string, string>) {
  const b = browser(t)
  const email = `secret-${uid()}@example.com`
  await ok(await b.send("POST", "/auth/sign-up/email", { name: "Secret Name", email, password: PASSWORD }, headers))
  return { b, email }
}
const QUESTION = { question: "Secret question", language: "en", earlier: [], files: [], trip: { days: [], places: [] } }
async function ask(b: Browser, headers: Record<string, string>) {
  const res = await b.send("POST", "/chat", QUESTION, headers)
  const text = await res.text()
  return { status: res.status, events: res.ok ? text.trim().split("\n").map((l) => JSON.parse(l) as SkyEvent) : [] }
}
const config = async (headers: Record<string, string>) => ((await (await browser(t).get("/config", headers)).json()) as Config).metrics
const me = async (b: Browser) => (await (await b.get("/me")).json()) as Me

describe("the server", () => {
  test("follows one person from signing up to asking Sky, without saying who it is", async () => {
    const { b, email } = await join(US)
    const { user, code } = await me(b)
    expect((await ask(b, US)).status).toBe(200)
    expect(sent.map((s) => s.event)).toEqual(["signed up", "asked Sky", "Sky finished"])
    expect(new Set(sent.map((s) => s.distinct_id))).toEqual(new Set([code]))
    expect(sent[0].properties).toMatchObject({ with: "email", country: "US", $process_person_profile: true, $geoip_disable: true })
    expect(sent[2].properties).toMatchObject({ how: "answered" })
    const all = JSON.stringify(sent)
    for (const secret of [email, user.id, "Secret", PASSWORD, "10.0."]) expect(all).not.toContain(secret)
  })
  test("doesn't follow someone in Europe who wasn't asked, or anyone who said no", async () => {
    for (const headers of [SPAIN, {}, { ...US, "Sec-GPC": "1" }]) {
      sent = []
      const { b } = await join(headers)
      await ask(b, headers)
      expect(sent).toHaveLength(3)
      expect(new Set(sent.map((s) => s.distinct_id)).size).toBe(3)
      expect(sent.every((s) => s.properties.$process_person_profile === false)).toBe(true)
      expect(JSON.stringify(sent)).not.toContain((await me(b)).code!)
    }
    const { b } = await join(US)
    sent = []
    b.cookies.set("skyhop-metrics", "no")
    await ask(b, US)
    expect(sent.some((s) => s.properties.$process_person_profile)).toBe(false)
    sent = []
    b.cookies.set("skyhop-metrics", "yes")
    await ask(b, SPAIN)
    expect(sent.length > 0 && sent.every((s) => s.properties.$process_person_profile)).toBe(true)
  })
  test("counts an internal fair-use margin once, without saying who or how much", async () => {
    vi.stubEnv("SKYHOP_PLANS", "on")
    const { b, email } = await join(US)
    const { user } = await me(b)
    const { skyCost, subscription } = await import("../server/db/schema.js")
    const { nanosOf } = await import("../server/cost.js")
    await t.db.insert(subscription).values({ userId: user.id, plan: "premium" })
    await t.db.insert(skyCost).values({ userId: user.id, period: new Date().toISOString().slice(0, 7), nanos: nanosOf(9.5) })
    sent = []
    expect((await ask(b, US)).status).toBe(200)
    expect(sent.filter((s) => s.event === "fair use margin")).toHaveLength(1)
    expect(sent.find((s) => s.event === "fair use margin")?.properties).toMatchObject({ plan: "premium" })
    const all = JSON.stringify(sent)
    for (const secret of [email, user.id, "Secret"]) expect(all).not.toContain(secret)
    sent = []
    expect((await ask(b, US)).status).toBe(200)
    expect(sent.filter((s) => s.event === "fair use margin")).toHaveLength(0)
  })
  test("counts the limit someone reached", async () => {
    vi.stubEnv("SKYHOP_PLANS", "on")
    const { b } = await join(US)
    await ask(b, US)
    sent = []
    expect((await ask(b, US)).status).toBeGreaterThanOrEqual(400)
    expect(sent).toMatchObject([{ event: "hit a limit", properties: { why: expect.stringContaining("free try") } }])
  })
  test("works the same when PostHog doesn't", async () => {
    down = true
    const { b } = await join(US)
    expect((await ask(b, US)).events.at(-1)).toEqual({ type: "done" })
  })
  test("sends nothing without a key, with a wrong one, or from a preview", async () => {
    for (const [key, env] of [["", ""], ["phx_private", ""], ["phc_test", "preview"]]) {
      vi.stubEnv("SKYHOP_POSTHOG_KEY", key)
      vi.stubEnv("VERCEL_ENV", env)
      const { b } = await join(US)
      expect(await config(US)).toBeNull()
      expect((await me(b)).code).toBeNull()
    }
    expect(sent).toEqual([])
  })
  test("says where people have to be asked first", async () => {
    expect(await config(US)).toEqual({ key: "phc_test", askFirst: false })
    for (const headers of [SPAIN, { "X-Vercel-IP-Country": "GB" }, {}]) expect(await config(headers)).toMatchObject({ askFirst: true })
  })
})

describe("the browser", () => {
  test("keeps secrets in addresses to itself", () => {
    expect(cleanUrl("https://skyhop.now/login?reset=SECRET&plan=plus-month#token")).toBe("https://skyhop.now/login?plan=plus-month")
    expect(cleanUrl("https://skyhop.now/?utm_source=tiktok&customer_session_token=SECRET")).toBe("https://skyhop.now/?utm_source=tiktok")
    expect(cleanUrl("$pageview")).toBe("$pageview")
  })
  test("names a change to a trip without what's in it", () => {
    expect(nameOfChange("POST", "/itineraries")).toBe("trip added")
    expect(nameOfChange("DELETE", "/itineraries/a")).toBe("trip removed")
    expect(nameOfChange("POST", "/itineraries/a/places")).toBe("place added")
    expect(nameOfChange("DELETE", "/itineraries/a/places/b?instead=c")).toBe("place removed")
    expect(nameOfChange("PUT", "/itineraries/a/days")).toBe("days sorted")
    expect(nameOfChange("PATCH", "/itineraries/a/days/b")).toBe("day changed")
    expect(nameOfChange("PUT", "/itineraries/a/days/b/stops/c")).toBe("stop added")
    expect(nameOfChange("PUT", "/itineraries/a/days/b/route")).toBe("route added")
    expect(nameOfChange("PUT", "/itineraries/a/categories/b/places")).toBe("places sorted")
    expect(nameOfChange("PATCH", "/me/settings")).toBeNull()
    // A budget and a cost look like any other change.
    expect(nameOfChange("PATCH", "/itineraries/a")).toBe("trip changed")
    expect(nameOfChange("PATCH", "/itineraries/a/places/b")).toBe("place changed")
  })
})
