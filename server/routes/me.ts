import { createHash } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { Hono, type Context } from "hono"
import { AVATAR_TYPES, KeptTrips, LIMITS, UpdateMe, UpdateSettings, type Me, type Settings, type User } from "../../shared/api.js"
import type { Db } from "../db/client.js"
import { avatar, itinerary, user, userSettings } from "../db/schema.js"
import { ApiFailure, body, notFound, type Env } from "../http.js"
import { theirs } from "../members.js"
import { sendAgain } from "../confirm.js"
import { codeOf } from "../metrics.js"
import { accessOf, bumpIfEditabilityMoved, changeable, keptTripIds, saveKeptTrips } from "../plans.js"
import { lockUser } from "../session.js"

const MAX_PIXELS = 1024

export const me = new Hono<Env>()

me.get("/", async (c) => {
  const db = c.get("db")
  const { id } = c.get("user")
  // Read again rather than taken from the session, which may be a little behind.
  const [[found], settings] = await Promise.all([db.select(userColumns).from(user).where(eq(user.id, id)), readSettings(db, id)])
  if (!found) throw notFound("account")
  return c.json({ user: found, settings, access: await accessOf(db, found), code: codeOf(id) } satisfies Me)
})

me.patch("/", async (c) => {
  const db = c.get("db")
  const { id } = c.get("user")
  const { name } = await body(c, UpdateMe)
  const [updated] = await db.update(user).set({ name }).where(eq(user.id, id)).returning(userColumns)
  if (!updated) throw notFound("account")
  return c.json({ user: updated, settings: await readSettings(db, id), access: await accessOf(db, updated), code: codeOf(id) } satisfies Me)
})

/** Sends the email to confirm their address again. */
me.post("/confirmation", async (c) => {
  const { db, auth, user: who } = c.var
  await sendAgain(db, auth, who, c.req.raw)
  return c.body(null, 204)
})

/** Which of their itineraries stay editable when Free keeps fewer than they have. */
me.put("/kept-trips", async (c) => {
  const { db, user: who } = c.var
  const { ids } = await body(c, KeptTrips)
  const kept = await db.transaction(async (tx) => {
    await lockUser(tx, who.id)
    const was = await changeable(tx, who.id)
    await saveKeptTrips(tx, who.id, ids)
    await bumpIfEditabilityMoved(tx, who.id, was)
    return keptTripIds(tx, who.id)
  })
  return c.json({ ids: kept })
})

me.patch("/settings", async (c) => {
  const db = c.get("db")
  const { id: userId } = c.get("user")
  const changes = await body(c, UpdateSettings)
  if (Object.keys(changes).length === 0) return c.json(await readSettings(db, userId))

  const settings = await db.transaction(async (tx) => {
    if (changes.currentItineraryId) {
      // So it can't be deleted before the settings point at it.
      await lockUser(tx, userId)
      const [found] = await tx
        .select({ id: itinerary.id })
        .from(itinerary)
        .where(and(eq(itinerary.id, changes.currentItineraryId), theirs(tx, userId)))
      if (!found) throw notFound("itinerary")
    }
    const [saved] = await tx
      .insert(userSettings)
      .values({ userId, ...changes })
      .onConflictDoUpdate({ target: userSettings.userId, set: changes })
      .returning(settingsColumns)
    return saved
  })
  return c.json(settings satisfies Settings)
})

me.put("/avatar", async (c) => {
  const { id: userId } = c.get("user")
  const data = await readImage(c)
  const contentType = checkImage(data)
  const hash = createHash("sha256").update(data).digest("hex")
  // The hash makes a new picture a new address, so browsers never show the old one.
  const image = `/api/me/avatar?v=${hash.slice(0, 16)}`

  await c.get("db").transaction(async (tx) => {
    const picture = { contentType, data, hash }
    await tx.insert(avatar).values({ userId, ...picture }).onConflictDoUpdate({ target: avatar.userId, set: picture })
    await tx.update(user).set({ image }).where(eq(user.id, userId))
  })
  return c.json({ image })
})

me.get("/avatar", async (c) => {
  const db = c.get("db")
  const mine = eq(avatar.userId, c.get("user").id)
  const [current] = await db.select({ hash: avatar.hash }).from(avatar).where(mine)
  if (!current) throw notFound("picture")

  const asked = c.req.header("If-None-Match")?.split(",").map((tag) => tag.trim().replace(/^W\//, ""))
  if (asked?.some((tag) => tag === "*" || tag === `"${current.hash}"`)) return c.body(null, 304, pictureHeaders(isExact(c, current.hash), current.hash))

  const [picture] = await db.select().from(avatar).where(mine)
  if (!picture) throw notFound("picture")
  return c.body(new Uint8Array(picture.data), 200, { ...pictureHeaders(isExact(c, picture.hash), picture.hash), "Content-Type": picture.contentType })
})

me.delete("/avatar", async (c) => {
  const { id: userId } = c.get("user")
  await c.get("db").transaction(async (tx) => {
    await tx.delete(avatar).where(eq(avatar.userId, userId))
    await tx.update(user).set({ image: null }).where(eq(user.id, userId))
  })
  return c.body(null, 204)
})

const userColumns = { id: user.id, name: user.name, email: user.email, image: user.image, publicId: user.publicId } satisfies Record<keyof User, unknown>

const settingsColumns = {
  currentItineraryId: userSettings.currentItineraryId,
  sidebarWidth: userSettings.sidebarWidth,
  routeBikes: userSettings.routeBikes,
  stayFilters: userSettings.stayFilters,
  language: userSettings.language,
} satisfies Record<keyof Settings, unknown>

async function readSettings(db: Db, userId: string): Promise<Settings> {
  const [saved] = await db.select(settingsColumns).from(userSettings).where(eq(userSettings.userId, userId))
  return saved ?? { currentItineraryId: null, sidebarWidth: null, routeBikes: true, stayFilters: null, language: null }
}

const isExact = (c: Context, hash: string) => c.req.query("v") === hash.slice(0, 16)

/** Only an address naming this exact picture can be kept without asking again. */
export function pictureHeaders(exact: boolean, hash: string) {
  return {
    ETag: `"${hash}"`,
    "Cache-Control": `private, max-age=${exact ? 86_400 : 0}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  }
}

/** The request body, given up on as soon as it's over the limit. */
async function readImage(c: Context): Promise<Buffer> {
  const tooLarge = () => new ApiFailure("too_large", `Pictures can be up to ${LIMITS.avatarBytes / 1024} KB.`)
  if (Number(c.req.header("Content-Length")) > LIMITS.avatarBytes) throw tooLarge()
  const reader = c.req.raw.body?.getReader()
  if (!reader) throw new ApiFailure("bad_request", "Send a picture.")

  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > LIMITS.avatarBytes) {
      await reader.cancel()
      throw tooLarge()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

type Header = { type: (typeof AVATAR_TYPES)[number]; width: number; height: number }

/** Its type, going by the bytes: the Content-Type sent along could say anything. */
function checkImage(data: Buffer): Header["type"] {
  const header = readPng(data) ?? readJpeg(data) ?? readWebp(data)
  if (!header || !header.width || !header.height) throw new ApiFailure("bad_request", "Use a WebP, PNG or JPEG picture.")
  if (header.width > MAX_PIXELS || header.height > MAX_PIXELS)
    throw new ApiFailure("bad_request", `Pictures can be up to ${MAX_PIXELS} by ${MAX_PIXELS} pixels.`)
  return header.type
}

function readPng(data: Buffer): Header | null {
  if (data.length < 24 || data.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n" || data.toString("latin1", 12, 16) !== "IHDR") return null
  return { type: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

function readJpeg(data: Buffer): Header | null {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return null
  // Step over each segment until the frame header, which has the size.
  let at = 2
  while (at + 9 <= data.length) {
    if (data[at] !== 0xff) return null
    const marker = data[at + 1]
    if (marker === 0xff) {
      at++ // Padding.
      continue
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) return { type: "image/jpeg", height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) }
    // The picture itself started, or ended, without a frame header.
    if (marker === 0xda || marker === 0xd9) return null
    const length = data.readUInt16BE(at + 2)
    if (length < 2) return null
    at += 2 + length
  }
  return null
}

function readWebp(data: Buffer): Header | null {
  if (data.length < 30 || data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WEBP") return null
  const type = "image/webp"
  switch (data.toString("latin1", 12, 16)) {
    case "VP8 ": // Lossy
      if (data.readUIntBE(23, 3) !== 0x9d012a) return null
      return { type, width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    case "VP8L": {
      // Lossless: two 14-bit numbers, each one less than the size.
      if (data[20] !== 0x2f) return null
      const bits = data.readUInt32LE(21)
      return { type, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    case "VP8X": // With transparency, animation or metadata
      return { type, width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 }
    default:
      return null
  }
}
