/** The questions the planner asks other services through the server. Nothing here leaves this computer. */
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { usage } from "../server/db/schema.js"
import { findSitePhoto, mayVisit, publicLookup, readPreview } from "../server/site-photo.js"
import { browser, makeApp, ok, refused, signUp, type Person, type TestApp } from "./helpers.js"

let t: TestApp
let who: Person
beforeAll(async () => {
  t = await makeApp()
})
beforeEach(async () => {
  who = await signUp(t)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const TRIP = "/fares?start=35.0,135.7&goal=34.9,135.8&start_time=2027-01-10T09:00:00"

describe("who may ask", () => {
  test.each([TRIP, "/yelp-photo?name=Ramen&lat=35&lng=135", "/site-photo?url=https://example.com", "/nominatim/search?q=Osaka&format=jsonv2"])("%s needs an account", async (path) => {
    await refused(browser(t).get(path), 401)
  })
})

test("one account can't use up the photo lookups everyone shares", async () => {
  await t.db.insert(usage).values({ key: `photos:${who.id}`, period: new Date().toISOString().slice(0, 10), count: 999, userId: who.id })
  vi.stubEnv("YELP_API_KEY", "")
  await ok(who.get("/yelp-photo?name=Ramen&lat=35&lng=135"))
  await refused(who.get("/yelp-photo?name=Ramen&lat=35&lng=135"), 422)
  await refused(who.get("/site-photo?url=http://localhost/"), 422)
})

test("many accounts together can't use up what everyone shares", async () => {
  vi.stubEnv("NAVITIME_API_KEY", "secret")
  vi.stubEnv("YELP_API_KEY", "secret")
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  const full = [["fares", 100], ["yelp-photos", 3000], ["site-photos", 20_000]] as const
  for (const [what, count] of full) {
    const row = { key: `${what}-everyone`, period: new Date().toISOString().slice(0, 10), count }
    await t.db.insert(usage).values(row).onConflictDoUpdate({ target: [usage.key, usage.period], set: { count } })
  }
  for (const path of [TRIP, "/yelp-photo?name=Ramen&lat=35&lng=135", "/site-photo?url=https://example.com"]) await refused(who.get(path), 422)
  expect(fetch).not.toHaveBeenCalled()
  await t.db.delete(usage)
})

describe("GET /fares", () => {
  test("asks for the quickest and the cheapest", async () => {
    vi.stubEnv("NAVITIME_API_KEY", "secret")
    const asked: URL[] = []
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(new URL(url))
      return Response.json({ items: [{ order: new URL(url).searchParams.get("order") }] })
    })
    expect(await ok(who.get(TRIP))).toEqual({ items: [{ order: "time" }, { order: "fare" }] })
    expect(asked).toHaveLength(2)
    expect(asked[0].searchParams.get("start")).toBe("35.0,135.7")
  })

  test("says so without a key, and asks nobody", async () => {
    vi.stubEnv("NAVITIME_API_KEY", "")
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    await refused(who.get(TRIP), 503)
    expect(fetch).not.toHaveBeenCalled()
  })

  test("turns away anything but a trip", async () => {
    vi.stubEnv("NAVITIME_API_KEY", "secret")
    await refused(who.get("/fares?start=x&goal=34.9,135.8&start_time=2027-01-10T09:00:00"), 400)
  })

  test("doesn't repeat what NAVITIME said", async () => {
    vi.stubEnv("NAVITIME_API_KEY", "secret")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubGlobal("fetch", async () => new Response("key secret is wrong", { status: 403 }))
    const res = await who.get(TRIP)
    expect(res.status).toBe(503)
    expect(await res.text()).not.toContain("secret")
  })

  test("one person can't use up everyone's", async () => {
    vi.stubEnv("NAVITIME_API_KEY", "secret")
    vi.stubGlobal("fetch", async () => Response.json({ items: [] }))
    for (let i = 0; i < 20; i++) await ok(who.get(TRIP))
    await refused(who.get(TRIP), 422)
    await ok((await signUp(t)).get(TRIP))
  })
})

describe("GET /yelp-photo", () => {
  test("is off without a key", async () => {
    vi.stubEnv("YELP_API_KEY", "")
    expect(await ok(who.get("/yelp-photo?name=Ramen&lat=35&lng=135"))).toEqual({ enabled: false })
  })

  test("finds the one with the same name", async () => {
    vi.stubEnv("YELP_API_KEY", "secret")
    vi.stubGlobal("fetch", async () => Response.json({ businesses: [{ name: "Ramen Sen", image_url: "https://i/1.jpg", url: "https://y/1" }] }))
    expect(await ok(who.get("/yelp-photo?name=Ramen%20Sen&lat=35&lng=135"))).toEqual({ enabled: true, photo: { image: "https://i/1.jpg", url: "https://y/1" } })
  })
})

describe("GET /site-photo", () => {
  test.each([
    "http://127.0.0.1/", "http://localhost/", "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/",
    "http://[::ffff:127.0.0.1]/", "http://2130706433/", "http://0x7f.1/", "http://0.0.0.0/", "file:///etc/passwd", "https://example.com:5432/", "nonsense",
  ])("never visits %s", async (url) => {
    const request = vi.spyOn(http, "request")
    expect(await ok(who.get(`/site-photo?url=${encodeURIComponent(url)}`))).toEqual({ image: null, description: null })
    // A name is only turned away once it's looked up; everything else before that.
    if (!url.includes("localhost")) expect(request).not.toHaveBeenCalled()
  })

  test("a name that points inside is never connected to", async () => {
    let visits = 0
    const server = http.createServer((_, res) => {
      visits++
      res.end("secret")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const error = await new Promise<Error | null>((resolve) =>
      http.get({ host: "localhost", port, lookup: publicLookup }, () => resolve(null)).on("error", resolve),
    )
    server.close()
    expect(error?.message).toBe("Not a public address.")
    expect(visits).toBe(0)
    expect(await findSitePhoto("http://localhost/")).toEqual({ image: null, description: null })
  })

  test("public addresses are fine", () => {
    expect(mayVisit(new URL("https://example.com/hotel"))).toBe(true)
    expect(mayVisit(new URL("http://93.184.215.14/"))).toBe(true)
  })

  test("a page full of unfinished tags doesn't keep the server busy", () => {
    const start = performance.now()
    readPreview("<meta".repeat(80_000), new URL("https://inn.example/"))
    expect(performance.now() - start).toBeLessThan(1000)
  })

  test("reads the photo and description a page gives", () => {
    const html = `<meta property="og:image" content="/a.jpg?x=1&amp;y=2"><meta name="description" content="A quiet inn beside the river, close to everything in town.">`
    expect(readPreview(html, new URL("https://inn.example/en/"))).toMatchObject({ image: "https://inn.example/a.jpg?x=1&y=2" })
  })
})

test("Nominatim is asked with a User-Agent, and the same question is not sent twice", async () => {
  const seen: { url: string; agent: string | null }[] = []
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    seen.push({ url: String(input), agent: new Headers(init?.headers).get("User-Agent") })
    return Response.json([{ lat: "34.68", lon: "135.52", display_name: "Osaka Castle", name: "Osaka Castle" }])
  })
  const first = await ok(who.get("/nominatim/search?q=Osaka+Castle&format=jsonv2"))
  const second = await ok(who.get("/nominatim/search?q=Osaka+Castle&format=jsonv2"))
  expect(first).toEqual(second)
  expect(seen).toHaveLength(1)
  expect(seen[0]!.url).toContain("nominatim.openstreetmap.org/search")
  expect(seen[0]!.agent).toMatch(/SkyHop/)
})
