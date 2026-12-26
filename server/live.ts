import { and, eq, gt, ne, sql } from "drizzle-orm"
import type { Live } from "../shared/api.js"
import type { Db, Tx } from "./db/client.js"
import { presence } from "./db/schema.js"
import { forLog } from "./http.js"
import { scrambled } from "./usage.js"

/**
 * Tells browsers at once that a trip changed, through Supabase's Realtime. Only that it changed: nothing of a
 * trip goes through it, and what changed is loaded from our own API, with its own checks. So Supabase needs no rules
 * about who may read what, and a mistake here can't show anyone a trip.
 *
 * A channel is open to whoever knows its name. The name can't be guessed, only this server can make it, and it's
 * new every hour, so someone who left a trip stops hearing when it changes.
 */
const HOUR_MS = 3_600_000
/** Browsers get the new name a little after the hour, not all at once. Until then the old one is told too. */
const OVERLAP_MS = 2 * 60_000

/** Where browsers listen, and the key that lets them. Both are public: every browser that listens gets them. */
function where() {
  const url = /^https:\/\/[a-z0-9.-]+$/.exec((process.env.SKYHOP_SUPABASE_URL ?? "").trim().replace(/\/+$/, ""))?.[0]
  const key = (process.env.SKYHOP_SUPABASE_KEY ?? "").trim()
  return url && key ? { url: `${url.replace(/^https/, "wss")}/realtime/v1`, key } : null
}

type Name = (hour: number) => string
const topicOf = (itineraryId: string): Name => (hour) => `trip-${scrambled("live", `${itineraryId}:${hour}`)}`
/** One person's own, for what isn't in a trip they have open: an invitation. */
const inboxOf = (userId: string): Name => (hour) => `you-${scrambled("live-inbox", `${userId}:${hour}`)}`

function ticket(name: Name, now: number): Live | null {
  const at = where()
  if (!at) return null
  const hour = Math.floor(now / HOUR_MS)
  return { ...at, topic: name(hour), until: new Date((hour + 1) * HOUR_MS).toISOString() }
}

/** What a browser needs to listen to this trip for the rest of the hour. Null when this isn't set up. Check first that the trip is theirs. */
export const ticketFor = (itineraryId: string, now = Date.now()) => ticket(topicOf(itineraryId), now)

/** The same for someone's invitations. Only ever give it to that person. */
export const inboxFor = (userId: string, now = Date.now()) => ticket(inboxOf(userId), now)

async function send(db: Db, name: Name, now: number) {
  const hour = Math.floor(now / HOUR_MS)
  for (const topic of [name(hour), ...(now % HOUR_MS < OVERLAP_MS ? [name(hour - 1)] : [])]) await db.execute(sql`select realtime.send('{}'::jsonb, 'changed', ${topic}, false)`)
}

/**
 * Whether someone else has the trip open now. For a change that takes away who has it open, like the trip itself:
 * ask before it, and tell them with `sure` once it's saved.
 */
export async function watched(tx: Tx | Db, itineraryId: string, byUserId: string) {
  if (!where()) return false
  const others = and(eq(presence.itineraryId, itineraryId), ne(presence.userId, byUserId), gt(presence.seenAt, sql`now() - interval '35 seconds'`))
  const [found] = await tx.select({ userId: presence.userId }).from(presence).where(others).limit(1)
  return found !== undefined
}

/**
 * Says that the trip changed, to those who listen. Only when someone else has it open: most trips are one person's.
 * Call it once the change is saved, or they'd load what was there before. It never fails: whoever misses it still
 * asks for the version now and then.
 */
export async function signal(db: Db, itineraryId: string, byUserId: string, { sure = false, now = Date.now() } = {}) {
  if (!where()) return
  try {
    if (!sure && !(await watched(db, itineraryId, byUserId))) return
    await send(db, topicOf(itineraryId), now)
  } catch (e) {
    console.error(`live: couldn't say that a trip changed. ${forLog(e)}`)
  }
}

/**
 * Says to these people that their invitations changed: a new one, or one that was taken back. Not which, nor from whom.
 * Like `signal`, call it once that's saved, and it never fails: they ask now and then anyway.
 */
export async function tell(db: Db, userIds: string[], { now = Date.now() } = {}) {
  if (!where()) return
  try {
    for (const userId of userIds) await send(db, inboxOf(userId), now)
  } catch (e) {
    console.error(`live: couldn't say that an invitation changed. ${forLog(e)}`)
  }
}
