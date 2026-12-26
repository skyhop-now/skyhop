import { PGlite } from "@electric-sql/pglite"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"
import { migrate } from "drizzle-orm/pglite/migrator"
import { Hono } from "hono"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { FIRST_DISPLAY, LIMITS, type Me, type StayFilters } from "../shared/api.js"
import type { Auth } from "../server/auth.js"
import type { Db } from "../server/db/client.js"
import * as schema from "../server/db/schema.js"
import { ApiFailure, type Env } from "../server/http.js"
import { me } from "../server/routes/me.js"

const pglite = new PGlite()
const db = drizzle(pglite, { schema }) as unknown as Db

// Signed in as whoever the x-user header names.
const app = new Hono<Env>()
app.use(async (c, next) => {
  const id = c.req.header("x-user") ?? "ann"
  c.set("db", db)
  c.set("auth", {} as Auth)
  c.set("user", { id, name: "From the session", email: `${id}@example.com`, image: null })
  await next()
})
app.route("/me", me)
app.onError((e, c) => {
  if (e instanceof ApiFailure) return c.json({ error: { code: e.code, message: e.message } }, e.status)
  throw e
})

const send = (method: string, path: string, json?: unknown, as = "ann") =>
  app.request(path, { method, headers: { "x-user": as }, body: json === undefined ? undefined : JSON.stringify(json) })
const upload = (data: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => app.request("/me/avatar", { method: "PUT", body: data, headers })
const getMe = async (as = "ann") => (await (await send("GET", "/me", undefined, as)).json()) as Me
const codeOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "server/db/migrations" })
})
afterAll(() => pglite.close())
beforeEach(async () => {
  await db.delete(schema.user)
  await db.insert(schema.user).values(["ann", "bob"].map((id) => ({ id, name: id, email: `${id}@example.com` })))
  await db.insert(schema.itinerary).values(["ann", "bob"].map((id) => ({ id: `${id}-trip`, userId: id, name: null, display: FIRST_DISPLAY })))
})

// Real 1x1 pictures.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
const WEBP = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")
const LOSSLESS = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64")

function png(width: number, height: number) {
  const data = Buffer.from(PNG)
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  return data
}
/** Just the headers: a JFIF segment, a quantization table, then the frame. */
function jpeg(width: number, height: number) {
  const frame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0])
  frame.writeUInt16BE(height, 5)
  frame.writeUInt16BE(width, 7)
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xff, 0xdb, 0, 3, 9]), frame, Buffer.from([0xff, 0xd9])])
}
function extendedWebp(width: number, height: number) {
  const data = Buffer.alloc(30)
  data.write("RIFF", 0)
  data.write("WEBPVP8X", 8)
  data.writeUIntLE(width - 1, 24, 3)
  data.writeUIntLE(height - 1, 27, 3)
  return data
}

describe("profile", () => {
  test("comes from the database, with the usual settings at first", async () => {
    expect(await getMe()).toEqual({
      user: { id: "ann", name: "ann", email: "ann@example.com", image: null, publicId: expect.stringMatching(/^[\dA-F]{8}$/) },
      settings: { currentItineraryId: null, sidebarWidth: null, routeBikes: true, stayFilters: null, language: null },
      access: { plan: null, endsAt: null, renewsAt: null, paid: false, passEndsAt: null, trips: 100, people: 5, maps: "google", ratings: true, sky: { max: 30, left: 30, per: "day" }, mustConfirm: false },
      code: null,
    })
  })

  test("renames only the signed-in person", async () => {
    const res = await send("PATCH", "/me", { name: "  Annie " })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Me).user.name).toBe("Annie")
    expect((await getMe()).user.name).toBe("Annie")
    expect((await getMe("bob")).user.name).toBe("bob")
  })

  test("refuses a bad name and ignores other fields", async () => {
    for (const bad of [{}, { name: " " }, { name: "a".repeat(101) }, { name: "a\0" }]) expect((await send("PATCH", "/me", bad)).status).toBe(400)
    await send("PATCH", "/me", { name: "Ann", email: "other@example.com", id: "bob" })
    expect((await getMe()).user).toMatchObject({ id: "ann", email: "ann@example.com" })
  })
})

describe("settings", () => {
  const stayFilters: StayFilters = { currency: "USD", price: [0, 300], rating: 8, stars: [4, 5], perks: [], adults: 2, rooms: 1, sort: "best" }

  test("merges only what's sent", async () => {
    await send("PATCH", "/me/settings", { sidebarWidth: 420, routeBikes: false })
    await send("PATCH", "/me/settings", { stayFilters, language: "zh" })
    const res = await send("PATCH", "/me/settings", { currentItineraryId: "ann-trip" })
    const all = { currentItineraryId: "ann-trip", sidebarWidth: 420, routeBikes: false, stayFilters, language: "zh" }
    expect(await res.json()).toEqual(all)
    expect((await getMe()).settings).toEqual(all)
    expect((await getMe("bob")).settings.sidebarWidth).toBeNull()
  })

  test("takes every language the app has", async () => {
    for (const language of ["en", "zh", "es"]) {
      const res = await send("PATCH", "/me/settings", { language })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ language })
    }
  })

  test("nothing to change answers what's there", async () => {
    const res = await send("PATCH", "/me/settings", {})
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ routeBikes: true })
  })

  test("only opens their own itinerary, and saves nothing otherwise", async () => {
    for (const currentItineraryId of ["bob-trip", "nowhere"]) {
      const res = await send("PATCH", "/me/settings", { currentItineraryId, sidebarWidth: 500 })
      expect(res.status).toBe(404)
      expect(await codeOf(res)).toBe("not_found")
    }
    expect((await getMe()).settings.sidebarWidth).toBeNull()
  })

  test("refuses bad values", async () => {
    for (const bad of [{ sidebarWidth: 5 }, { routeBikes: "yes" }, { currentItineraryId: null }, { language: "fr" }, { language: null }, []])
      expect((await send("PATCH", "/me/settings", bad)).status).toBe(400)
  })
})

describe("avatar", () => {
  test("saves, serves and replaces a picture", async () => {
    // The type sent along is wrong on purpose.
    const res = await upload(PNG, { "Content-Type": "text/html" })
    expect(res.status).toBe(200)
    const { image } = (await res.json()) as { image: string }
    expect(image).toMatch(/^\/api\/me\/avatar\?v=[0-9a-f]{16}$/)
    expect((await getMe()).user.image).toBe(image)

    const served = await send("GET", image.replace("/api", ""))
    expect(served.status).toBe(200)
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true)
    expect(served.headers.get("Content-Type")).toBe("image/png")
    expect(served.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(served.headers.get("Cache-Control")).toBe("private, max-age=86400")
    expect(served.headers.get("Content-Security-Policy")).toContain("default-src 'none'")

    const replaced = (await (await upload(WEBP)).json()) as { image: string }
    expect(replaced.image).not.toBe(image)
    const now = await send("GET", "/me/avatar")
    expect(now.headers.get("Content-Type")).toBe("image/webp")
    expect(now.headers.get("Cache-Control")).toBe("private, max-age=0")
  })

  test("answers 304 when the browser has it", async () => {
    await upload(PNG)
    const etag = (await send("GET", "/me/avatar")).headers.get("ETag")!
    for (const tag of [etag, `W/${etag}`, `"old", ${etag}`]) {
      const res = await app.request("/me/avatar", { headers: { "If-None-Match": tag } })
      expect(res.status).toBe(304)
      expect(res.headers.get("ETag")).toBe(etag)
      expect(await res.text()).toBe("")
    }
    expect((await app.request("/me/avatar", { headers: { "If-None-Match": '"old"' } })).status).toBe(200)
  })

  test("is only theirs", async () => {
    await upload(PNG)
    expect((await send("GET", "/me/avatar", undefined, "bob")).status).toBe(404)
    await send("DELETE", "/me/avatar", undefined, "bob")
    expect((await send("GET", "/me/avatar")).status).toBe(200)
  })

  test("takes every format up to 1024 by 1024", async () => {
    for (const data of [png(1024, 1024), jpeg(1024, 1024), WEBP, LOSSLESS, extendedWebp(1024, 1024)]) expect((await upload(data)).status).toBe(200)
    for (const data of [png(1025, 10), png(10, 1025), jpeg(1025, 10), jpeg(10, 1025), extendedWebp(1025, 10), extendedWebp(10, 1025)])
      expect((await upload(data)).status).toBe(400)
  })

  test("refuses anything else", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    for (const data of ["", svg, "GIF89a".padEnd(40, "\0"), PNG.subarray(0, 20), jpeg(9, 9).subarray(0, 12), WEBP.subarray(0, 20), png(0, 0)]) {
      const res = await upload(data, { "Content-Type": "image/png" })
      expect(res.status).toBe(400)
      expect(await codeOf(res)).toBe("bad_request")
    }
    expect((await getMe()).user.image).toBeNull()
  })

  test("refuses more than the limit, with or without a Content-Length", async () => {
    const full = Buffer.concat([PNG, Buffer.alloc(LIMITS.avatarBytes - PNG.length)])
    expect((await upload(full)).status).toBe(200)

    expect((await upload(PNG, { "Content-Length": String(LIMITS.avatarBytes + 1) })).status).toBe(413)

    let sent = 0
    const endless = new ReadableStream({
      pull(controller) {
        sent += 65_536
        controller.enqueue(new Uint8Array(65_536))
      },
    })
    const res = await app.request("/me/avatar", { method: "PUT", body: endless, duplex: "half" } as RequestInit)
    expect(res.status).toBe(413)
    expect(await codeOf(res)).toBe("too_large")
    expect(sent).toBeLessThan(LIMITS.avatarBytes * 2)
  })

  test("deletes it, more than once, including a Google photo", async () => {
    await upload(PNG)
    expect((await send("DELETE", "/me/avatar")).status).toBe(204)
    expect((await send("DELETE", "/me/avatar")).status).toBe(204)
    expect((await send("GET", "/me/avatar")).status).toBe(404)
    expect((await getMe()).user.image).toBeNull()

    await db.update(schema.user).set({ image: "https://example.com/photo.jpg" }).where(eq(schema.user.id, "ann"))
    await send("DELETE", "/me/avatar")
    expect((await getMe()).user.image).toBeNull()
  })
})
