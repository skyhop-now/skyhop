/** Turning Sky or Google Maps off with SKY_DISABLED and MAPS_DISABLED. */
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import { usage } from "../server/db/schema.js"
import { browser, makeApp, refused, signUp, type Person, type TestApp } from "./helpers.js"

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
