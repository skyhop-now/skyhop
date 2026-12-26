/** Turning Sky or Google Maps off with SKY_DISABLED and MAPS_DISABLED. */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { usage } from "../server/db/schema.js"
import { browser, makeApp, refused, signUp, type Person, type TestApp } from "./helpers.js"

vi.mock("../src/lib/hotels", () => ({ loadFilters: () => ({ currency: "USD", adults: 2, rooms: 1 }) }))

let t: TestApp
let who: Person
beforeAll(async () => {
  t = await makeApp()
})
beforeEach(async () => {
  vi.stubEnv("GEMINI_API_KEY", "")
  vi.stubEnv("MONID_API_KEY", "")
  vi.stubEnv("SKY_DISABLED", "")
  vi.stubEnv("MAPS_DISABLED", "")
  who = await signUp(t)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

const QUESTION = { question: "Where do locals eat?", language: "en", trip: { places: [], days: [] } }
const config = async () => (await browser(t).get("/config")).json()
const counted = async () => (await t.db.select().from(usage)).reduce((sum, row) => sum + row.count, 0)

test("both are off unless they're set", async () => {
  expect(await config()).toMatchObject({ skyDisabled: false, mapsDisabled: false })
  vi.stubEnv("SKY_DISABLED", "off")
  vi.stubEnv("MAPS_DISABLED", "maybe")
  expect(await config()).toMatchObject({ skyDisabled: false, mapsDisabled: false })
  expect((await who.post("/chat", QUESTION)).status).toBe(200)
})

test.each(["on", "true", "YES", " 1 "])("says so in /config when set to %j", async (value) => {
  vi.stubEnv("SKY_DISABLED", value)
  vi.stubEnv("MAPS_DISABLED", value)
  expect(await config()).toMatchObject({ skyDisabled: true, mapsDisabled: true })
})

test("each switch works on its own", async () => {
  vi.stubEnv("MAPS_DISABLED", "on")
  expect(await config()).toMatchObject({ skyDisabled: false, mapsDisabled: true })
  expect((await who.post("/chat", QUESTION)).status).toBe(200)
  vi.stubEnv("MAPS_DISABLED", "")
  vi.stubEnv("SKY_DISABLED", "on")
  expect(await config()).toMatchObject({ skyDisabled: true, mapsDisabled: false })
})

test("Sky says it's unavailable, without counting the question", async () => {
  const before = await counted()
  vi.stubEnv("SKY_DISABLED", "on")
  const res = await who.post("/chat", QUESTION)
  await refused(res.clone(), 503)
  expect(await res.json()).toEqual({ error: { code: "unavailable", message: "Sky is temporarily unavailable. Try again later." } })
  expect(await counted()).toBe(before)
})

test("a leg isn't answered either", async () => {
  vi.stubEnv("SKY_DISABLED", "on")
  await refused(who.post("/chat", { ...QUESTION, went: { token: "x", done: [], files: "", said: "", results: [] } }), 503)
})

test("still needs an account, and turns away other websites", async () => {
  vi.stubEnv("SKY_DISABLED", "on")
  await refused(browser(t).post("/chat", QUESTION), 401)
  await refused(who.send("POST", "/chat", QUESTION, { Origin: "https://elsewhere.example" }), 403)
})

test("questions while it's off don't use up the day's questions", async () => {
  vi.stubEnv("SKY_DISABLED", "on")
  for (let i = 0; i < 35; i++) await refused(who.post("/chat", QUESTION), 503)
  vi.stubEnv("SKY_DISABLED", "")
  for (let i = 0; i < 30; i++) expect((await who.post("/chat", QUESTION)).status).toBe(200)
  await refused(who.post("/chat", QUESTION), 422)
})

test("on the real site too, and never the sample", async () => {
  vi.stubEnv("VERCEL", "1")
  vi.stubEnv("SKY_DISABLED", "on")
  const res = await who.post("/chat", QUESTION)
  expect(res.status).toBe(503)
  expect(await res.json()).toMatchObject({ error: { message: "Sky is temporarily unavailable. Try again later." } })
})

/** The browser, with MAPS_DISABLED: Google stays off for the map and for Sky, on Free and on a paid plan. */
describe("MAPS_DISABLED in the browser", () => {
  const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)
  type Maps = { maps: "google" | "open"; ratings: boolean }
  type Google = {
    chooseMaps(access: Maps): void
    usesGoogle(): boolean
    showsRatings(): boolean
    findsOnGoogle(): boolean
    loadGoogle(language: string): Promise<void>
    learnMapsSwitch(): Promise<void>
  }
  const FREE: Maps = { maps: "open", ratings: false }
  const PAID: Maps = { maps: "google", ratings: true }
  const SPOT = { name: "Osaka Castle", localName: "", address: "", kind: "sight", mustBook: false }
  const AREA = { name: "Osaka", lat: 34.69, lng: 135.5, radiusKm: 15, language: "ja" }

  let scripts: { src: string }[]
  let googleAsked: number
  let mapsDisabled: boolean

  async function site() {
    vi.resetModules()
    vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", "a-key")
    return (await load("google")) as Google
  }

  beforeEach(() => {
    scripts = []
    googleAsked = 0
    mapsDisabled = true
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal("addEventListener", () => {})
    vi.stubGlobal("navigator", { language: "en", onLine: true })
    const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
    vi.stubGlobal("document", {
      documentElement: {},
      head: { ...node, append: (script: (typeof scripts)[number]) => scripts.push(script) },
      createElement: () => ({ ...node, remove: () => {} }),
      createTextNode: () => node,
      addEventListener: () => {},
    })
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input)
      if (url === "/api/config") return Response.json({ mapsDisabled, skyDisabled: false })
      if (url.includes("maps.googleapis.com")) {
        googleAsked++
        return new Response("", { status: 500 })
      }
      if (url.includes("photon")) {
        return Response.json({
          features: [{ geometry: { coordinates: [135.526, 34.687] }, properties: { name: "Osaka Castle", osm_type: "W", osm_id: 1, osm_key: "tourism", osm_value: "castle", city: "Osaka" } }],
        })
      }
      return Response.json([])
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test.each([
    ["Free", FREE],
    ["a paid plan", PAID],
  ] as const)("with MAPS_DISABLED, %s never looks a place up on Google or loads its script", async (_plan, access) => {
    const google = await site()
    await google.learnMapsSwitch()
    google.chooseMaps(access)
    expect([google.usesGoogle(), google.showsRatings(), google.findsOnGoogle()]).toEqual([false, false, false])
    await google.loadGoogle("en")
    expect(scripts).toHaveLength(0)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { locate } = (await load("sky")) as { locate(spot: object, area: object, places: [], signal: AbortSignal): Promise<object | string> }
    const found = await locate(SPOT, AREA, [], new AbortController().signal)
    expect(found).toMatchObject({ name: "Osaka Castle", lat: 34.687, lng: 135.526 })
    expect(googleAsked).toBe(0)
    expect(scripts).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  test("without MAPS_DISABLED, Free still finds Sky's places on Google", async () => {
    mapsDisabled = false
    const google = await site()
    await google.learnMapsSwitch()
    google.chooseMaps(FREE)
    expect(google.findsOnGoogle()).toBe(true)
    const loading = google.loadGoogle("en")
    expect(scripts).toHaveLength(1)
    expect(scripts[0]!.src).toContain("maps.googleapis.com")
    const callback = new URL(scripts[0]!.src).searchParams.get("callback")!
    ;(globalThis as unknown as Record<string, () => void>)[callback]!()
    await loading
  })
})
