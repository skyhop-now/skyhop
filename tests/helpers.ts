import { randomUUID } from "node:crypto"
import path from "node:path"
import { PGlite } from "@electric-sql/pglite"
import { sql } from "drizzle-orm"
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import { expect } from "vitest"
import type { Category, Day, ErrorCode, FullItinerary, ItineraryList, Me, Place, Trip } from "../shared/api.js"
import { connect, type Db } from "../server/db/client.js"
import * as schema from "../server/db/schema.js"

export const ORIGIN = "http://localhost"
// Read when the server's files load, so they are set before those are imported below.
process.env.BETTER_AUTH_SECRET = "only-for-tests-only-for-tests-only-for-tests"
process.env.BETTER_AUTH_URL = ORIGIN

const migrationsFolder = path.resolve(import.meta.dirname, "../server/db/migrations")

/**
 * An empty database. PGlite runs one transaction at a time, so set TEST_DATABASE_URL to a Postgres server
 * (each call makes its own database there) to see what really happens when requests overlap.
 */
export async function makeDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL
  if (!url) {
    const db = drizzle(new PGlite(), { schema })
    await migrate(db, { migrationsFolder })
    return db as unknown as Db
  }
  const name = `test_${randomUUID().replaceAll("-", "")}`
  await connect(url).execute(sql.raw(`create database ${name}`))
  const own = new URL(url)
  own.pathname = `/${name}`
  const db = connect(own.href)
  await migratePg(db as unknown as Parameters<typeof migratePg>[0], { migrationsFolder })
  return db
}

export async function makeApp() {
  const [{ createApp }, { createAuth }] = await Promise.all([import("../server/app.js"), import("../server/auth.js")])
  const db = await makeDb()
  const app = createApp({ db, auth: createAuth(db) })
  return { db, app }
}
export type TestApp = Awaited<ReturnType<typeof makeApp>>

let addresses = 0

/** A browser: keeps its cookies, and has its own IP address so sign-in limits don't mix. */
export function browser({ app }: TestApp) {
  const cookies = new Map<string, string>()
  const ip = `10.0.${Math.floor(++addresses / 250)}.${(addresses % 250) + 1}`

  async function send(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const raw = typeof body === "string" || body instanceof Uint8Array
    const res = await app.request(`${ORIGIN}/api${url}`, {
      method,
      headers: {
        Origin: ORIGIN,
        "X-Forwarded-For": ip,
        ...(cookies.size > 0 && { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as string) : JSON.stringify(body),
    })
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";")
      const at = pair.indexOf("=")
      const value = pair.slice(at + 1)
      if (value === "" || /max-age=0/i.test(line)) cookies.delete(pair.slice(0, at))
      else cookies.set(pair.slice(0, at), value)
    }
    return res
  }

  return {
    cookies,
    send,
    get: (url: string, headers?: Record<string, string>) => send("GET", url, undefined, headers),
    post: (url: string, body: unknown) => send("POST", url, body),
    put: (url: string, body?: unknown) => send("PUT", url, body),
    patch: (url: string, body: unknown) => send("PATCH", url, body),
    del: (url: string) => send("DELETE", url),
  }
}
export type Browser = ReturnType<typeof browser>

export const PASSWORD = "correct horse battery staple"

export async function signUp(t: TestApp, email = `${randomUUID()}@example.com`) {
  const b = browser(t)
  const res = await b.post("/auth/sign-up/email", { name: "Test person", email, password: PASSWORD })
  if (res.status !== 200) throw new Error(`Signing up answered ${res.status}: ${await res.text()}`)
  const { user } = (await res.json()) as { user: { id: string } }
  return { ...b, id: user.id, email }
}
export type Person = Awaited<ReturnType<typeof signUp>>

/** The answer's JSON, once its status is checked. The body is in the message when it isn't. */
export async function ok<T>(answer: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await answer
  const text = await res.text()
  expect(res.status, text).toBe(status)
  return JSON.parse(text) as T
}

export async function gone(answer: Response | Promise<Response>) {
  const res = await answer
  const text = await res.text()
  expect(res.status, text).toBe(204)
  expect(text).toBe("")
}

const CODES: Record<number, ErrorCode> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  422: "limit_reached",
  429: "too_many",
  503: "unavailable",
}

/** The answer is this error, in the shape every error has. */
export async function refused(answer: Response | Promise<Response>, ...statuses: number[]) {
  const res = await answer
  const text = await res.text()
  expect(statuses, `${res.status}: ${text.slice(0, 500)}`).toContain(res.status)
  expect(res.headers.get("content-type")).toMatch(/^application\/json/)
  expect(JSON.parse(text)).toEqual({ error: { code: CODES[res.status], message: expect.stringMatching(/./) } })
}

// ---- Things to save ----

export const uid = () => randomUUID()

export const aPlace = (over: Partial<Place> = {}): Place => ({
  id: uid(),
  name: "Fushimi Inari Taisha",
  address: "68 Fukakusa Yabunouchicho, Kyoto",
  lat: 34.96714,
  lng: 135.77267,
  categoryId: "destinations",
  createdAt: 1_790_000_000_123,
  ...over,
})
export const aCategory = (over: Partial<Category> = {}): Category => ({ id: uid(), name: "Museums", color: "#a855f7", ...over })
export const aDay = (over: Partial<Pick<Day, "id" | "name" | "date">> = {}) => ({ id: uid(), name: "Day 1", date: "2027-04-02", ...over })
export const aLeg = (fromId: string, toId: string, minutes = 12.5) => ({ fromId, toId, minutes, steps: [{ mode: "walk" as const, minutes }] })

/** A trip that uses every field there is, with everything out of alphabetical order. */
export function fullTrip(): Trip {
  const [temple, hotel, ramen, plain] = ["z-temple", "m-hotel", "a-ramen", "k-plain"]
  return {
    categories: [
      { id: "stays", name: "Places to Stay", color: "#f59e0b" },
      { id: "destinations", name: "Destinations", color: "#3B82F6" },
      { id: "eat", name: "Places to Eat", color: "#10b981" },
      { id: "empty", name: "Nothing yet", color: "#000000" },
    ],
    places: [
      aPlace({ id: temple, wikidata: "Q1050253", googlePlaceId: "ChIJ_abc-123", website: "https://example.com/?a=1&b=2", notes: "Go early.\n\nBring water.", booking: "done", cost: { amount: 0, currency: "JPY", estimate: false } }),
      aPlace({ id: hotel, name: "Hotel", categoryId: "stays", lat: -33.868819999999999, lng: -179.99999999999, createdAt: 0 }),
      aPlace({ id: ramen, name: "Ramen", categoryId: "eat", meal: "dinner", cost: { amount: 24.5, currency: "USD", estimate: true }, address: "", lat: 90, lng: 180, createdAt: 1 }),
      aPlace({ id: plain, name: "", notes: "", lat: 0, lng: 0 }),
    ],
    days: [
      {
        id: "d9",
        name: "Arrive",
        date: "2027-04-02",
        placeIds: [temple, hotel, ramen],
        legs: [
          {
            fromId: temple,
            toId: hotel,
            minutes: 41.25,
            steps: [
              { mode: "walk", minutes: 4 },
              { mode: "train", minutes: 37.25, line: "JR Nara Line", from: "Inari", to: "Kyōto", toward: "Kyōto" },
            ],
            others: [{ mode: "walk", minutes: 90 }, { mode: "bike", minutes: 30.5 }],
          },
          { fromId: hotel, toId: ramen, minutes: 0, steps: [], noTransit: true },
        ],
      },
      { id: "d1", name: "Same places again", date: "", placeIds: [ramen, temple] },
      { id: "d5", name: "Nothing planned", date: "2024-02-29", placeIds: [] },
    ],
    budget: { amount: 300_000, currency: "JPY" },
    display: { view: "days", categoryFilter: "eat", dayFilter: "d9", collapsedCategories: ["stays", "eat"], collapsedDays: ["d1"] },
  }
}

export const contents = ({ categories, places, days, budget, display }: FullItinerary): Trip => ({ categories, places, days, ...(budget && { budget }), display })

/** A new itinerary, with this trip in it. */
export async function newItinerary(who: Person, trip?: Trip, id: string = uid()) {
  return ok<FullItinerary>(who.post("/itineraries", { id, name: "Trip", ...(trip && { trip }) }), 201)
}
export const read = (who: Browser, id: string) => ok<FullItinerary>(who.get(`/itineraries/${id}`))
export const list = (who: Browser) => ok<ItineraryList>(who.get("/itineraries"))
export const getMe = (who: Browser) => ok<Me>(who.get("/me"))
export const dayOf = async (who: Browser, id: string, dayId: string) => (await read(who, id)).days.find((d) => d.id === dayId)!

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The smallest real pictures of each kind.
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)
export const WEBP = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")
export const JPEG = Buffer.concat([
  Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"),
  Buffer.from("ffdb004300" + "08".repeat(64), "hex"),
  Buffer.from("ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f0054ffd9", "hex"),
])
