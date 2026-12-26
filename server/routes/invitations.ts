import { randomInt } from "node:crypto"
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { Hono, type Context } from "hono"
import type { z } from "zod"
import { CODE_CHARACTERS, CODE_LENGTH, FindPerson, Id, LIMITS, MakeCode, SendInvitation, UseCode, type FoundPerson, type Invitation, type JoinCode, type LiveTicket, type LookedUp } from "../../shared/api.js"
import type { Db, Tx } from "../db/client.js"
import { category, itinerary, joinCode, member, user } from "../db/schema.js"
import { afterwards, ApiFailure, body, ipOf, notFound, type Env } from "../http.js"
import { inboxFor, signal, tell } from "../live.js"
import { theirs, toPerson } from "../members.js"
import { hearsAtOnce, needHosting, needPlaceWith, networkCounter, networkCounterAt } from "../plans.js"
import { lockUser } from "../session.js"
import { touch } from "./itineraries.js"
import { countOf, countOne, dailyLimit, DAY_MS, today, uncountOne } from "../usage.js"

/** An address or ID says whose account it is, so nobody may try out long lists of them. */
const search = dailyLimit("find-person", 100, "That's a lot of searches for one day. Try again tomorrow.")
const invite = dailyLimit("invite", 50, "That's a lot of invitations for one day. Try again tomorrow.")

/** Better Auth keeps addresses in small letters. */
const isWhom = (whom: z.output<typeof FindPerson>) => ("publicId" in whom ? eq(user.publicId, whom.publicId) : eq(user.email, whom.email))
async function byWhom(db: Db, whom: z.output<typeof FindPerson>) {
  const [found] = await db.select({ id: user.id, name: user.name, image: user.image }).from(user).where(isWhom(whom))
  return found
}

export const invitations = new Hono<Env>()

/** What someone sees of itineraries before they join them. */
async function describe(tx: Tx, ids: string[]): Promise<Invitation[]> {
  if (!ids.length) return []
  const rows = await tx
    .select({
      id: itinerary.id,
      name: itinerary.name,
      host: { name: user.name, image: user.image },
      dayCount: sql<number>`(select count(*)::int from "day" where "day"."itinerary_id" = "itinerary"."id")`,
    })
    .from(itinerary)
    .innerJoin(user, eq(user.id, itinerary.userId))
    .where(inArray(itinerary.id, ids))
  const list: Invitation[] = []
  for (const { id, name, host, dayCount } of rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))) {
    const joined = await tx
      .select({ name: user.name, image: user.image })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.itineraryId, id), isNotNull(member.joinedAt)))
      .orderBy(asc(member.joinedAt), asc(user.id))
    const categories = await tx
      .select({ id: category.id, name: category.name, placeCount: sql<number>`(select count(*)::int from "place" where "place"."itinerary_id" = "category"."itinerary_id" and "place"."category_id" = "category"."id")` })
      .from(category)
      .where(eq(category.itineraryId, id))
      .orderBy(asc(category.position), asc(category.id))
    list.push({ id, name, people: [host, ...joined].map(toPerson), dayCount, categories })
  }
  return list
}

const goneInvite = () => new ApiFailure("not_found", "This invite has expired or was taken back.")

/**
 * Joins it, unless they're in it or it's theirs. Whoever wasn't invited needs a free place. Says whether they're new in it.
 * Locks the host, then the trip, then the joiner, the same order as changing() and syncPlan.
 */
async function join(tx: Tx, itineraryId: string, userId: string, stillGood?: (tx: Tx) => Promise<void>) {
  const mine = and(eq(member.itineraryId, itineraryId), eq(member.userId, userId))
  const [found] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, itineraryId))
  if (!found) throw notFound("itinerary")
  await lockUser(tx, found.hostId)
  const [trip] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, itineraryId)).for("update")
  if (!trip) throw notFound("itinerary")
  if (userId !== trip.hostId) await lockUser(tx, userId)
  if (stillGood) await stillGood(tx)
  const [there] = await tx.select({ joinedAt: member.joinedAt }).from(member).where(mine)
  if (trip.hostId === userId || there?.joinedAt) return false
  const [{ used }] = await tx.select({ used: count() }).from(itinerary).where(theirs(tx, userId))
  if (used >= LIMITS.itineraries) throw new ApiFailure("limit_reached", `You can have up to ${LIMITS.itineraries} itineraries.`)
  await needPlace(tx, itineraryId, trip.hostId, !!there)
  if (there) await tx.update(member).set({ joinedAt: new Date() }).where(mine)
  else await tx.insert(member).values({ itineraryId, userId, joinedAt: new Date() })
  // So the others' apps see who is in it now.
  await touch(tx, itineraryId)
  return true
}

/** How many fit depends on the host's plan. */
async function needPlace(tx: Tx, itineraryId: string, hostId: string, isInvited = false) {
  const [{ used }] = await tx.select({ used: count() }).from(member).where(eq(member.itineraryId, itineraryId))
  await needPlaceWith(tx, hostId, used, isInvited)
}

/** What someone is invited to and hasn't joined, oldest first. */
invitations.get("/", async (c) => {
  const answer = await c.var.db.transaction(
    async (tx) => {
      const rows = await tx
        .select({ id: member.itineraryId })
        .from(member)
        .where(and(eq(member.userId, c.var.user.id), isNull(member.joinedAt)))
        .orderBy(asc(member.createdAt), asc(member.itineraryId))
        .limit(20)
      return describe(tx, rows.map((r) => r.id))
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  )
  return c.json({ invitations: answer })
})

/** How to hear at once about a new invitation, on Premium. Everyone else gets null, and goes on asking. */
invitations.get("/live", async (c) => {
  const { db, user: who } = c.var
  return c.json({ live: (await hearsAtOnce(db, who.id, who.id)) ? inboxFor(who.id) : null } satisfies LiveTicket)
})

/** A POST, so that the address doesn't end up in a log. */
invitations.post("/find", async (c) => {
  const whom = await body(c, FindPerson)
  // Only someone who can invite has a reason to look.
  await needHosting(c.var.db, c.var.user.id)
  await search(c.var.db, c.var.user.id)
  const found = await byWhom(c.var.db, whom)
  return c.json({ person: found && found.id !== c.var.user.id ? toPerson(found) : null } satisfies FoundPerson)
})

/** Only the host can invite, on a plan that hosts. Inviting someone again changes nothing. */
invitations.post("/", async (c) => {
  const { itineraryId, ...whom } = await body(c, SendInvitation)
  const { db, user: host } = c.var
  await needHosting(db, host.id)
  await invite(db, host.id)
  const invited = await db.transaction(async (tx) => {
    await lockUser(tx, host.id)
    const [trip] = await tx.select({ id: itinerary.id }).from(itinerary).where(and(eq(itinerary.id, itineraryId), eq(itinerary.userId, host.id))).for("update")
    if (!trip) throw notFound("itinerary")
    const [guest] = await tx.select({ id: user.id }).from(user).where(isWhom(whom))
    if (!guest || guest.id === host.id) throw notFound("person")
    const [there] = await tx.select({ id: member.userId }).from(member).where(and(eq(member.itineraryId, itineraryId), eq(member.userId, guest.id)))
    if (there) return null
    await needPlace(tx, itineraryId, host.id)
    await tx.insert(member).values({ itineraryId, userId: guest.id })
    return guest.id
  })
  // It shows on their screen at once.
  if (invited) afterwards(tell(db, [invited]))
  return c.body(null, 204)
})

/** Accepting again changes nothing. */
invitations.post("/:id/accept", async (c) => {
  const id = Id.safeParse(c.req.param("id"))
  if (!id.success) throw notFound("invitation")
  const userId = c.var.user.id
  const joined = await c.var.db.transaction(async (tx) => {
    return join(tx, id.data, userId, async (inner) => {
      const [invited] = await inner.select({ id: member.userId }).from(member).where(and(eq(member.itineraryId, id.data), eq(member.userId, userId)))
      if (!invited) throw notFound("invitation")
    })
  })
  if (joined) afterwards(signal(c.var.db, id.data, userId))
  return c.body(null, 204)
})

/** Declines it. One they already joined stays, and declining again changes nothing. */
invitations.delete("/:id", async (c) => {
  const id = Id.safeParse(c.req.param("id"))
  if (id.success) {
    const declined = await c.var.db.transaction(async (tx) => {
      const waiting = and(eq(member.itineraryId, id.data), eq(member.userId, c.var.user.id), isNull(member.joinedAt))
      const [found] = await tx.select({ id: member.itineraryId }).from(member).where(waiting)
      if (!found) return false
      // So the host's app sees that it may not be a group any more.
      await touch(tx, id.data)
      await tx.delete(member).where(waiting)
      return true
    })
    if (declined) afterwards(signal(c.var.db, id.data, c.var.user.id))
  }
  return c.body(null, 204)
})

// ---- Codes ----

const CODE_LASTS_MS = DAY_MS
/** Wrong codes in a day. There are a billion codes, so this few guesses never find one. */
const WRONG_EACH = 20
const WRONG_NETWORK = 100
/** Lookups from one signed-out network. A person opening a link needs a handful, not dozens. */
export const LOOK_MINUTE = 10
export const LOOK_HOUR = 50
/** Signed-in lookups, per person. The join dialog looks once for each code they type. */
export const LOOK_MINUTE_USER = 60
export const LOOK_HOUR_USER = 200
/** Failed lookups from everyone in an hour. Only misses count, so a real invite still opens. */
export const LOOK_FAILED_HOUR = 1000
/** Found and not-found wait at least this long, so one isn't quicker to tell apart. */
export const LOOK_MS = 40
/** When failed lookups have filled the hour, everyone waits this much longer. */
export const LOOK_SLOW_MS = 250
const LOOK_BUSY = "Too many invite lookups right now. Try again in a minute."

const minuteOf = (now = new Date()) => now.toISOString().slice(0, 16)
const hourOf = (now = new Date()) => now.toISOString().slice(0, 13)
const untilMinute = (now = Date.now()) => Math.max(1, Math.ceil((60_000 - (now % 60_000)) / 1000))
const untilHour = (now = Date.now()) => Math.max(1, Math.ceil((3_600_000 - (now % 3_600_000)) / 1000))
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const failedLooks = () => ({ key: "join-look-failed", period: hourOf() })

async function takeLook(db: Db, counter: { key: string; period: string; userId?: string }, max: number, retryAfter: number) {
  if (!(await countOne(db, counter, max))) throw new ApiFailure("too_many", LOOK_BUSY, retryAfter)
}

/** Counts this lookup before the code is checked, so many at once can't get past the limit. */
async function limitLook(c: Context<Env>) {
  const { db } = c.var
  const who = c.var.user as typeof c.var.user | undefined
  const ip = ipOf(c)
  if (who) {
    await takeLook(db, { key: `join-look:${who.id}`, period: minuteOf(), userId: who.id }, LOOK_MINUTE_USER, untilMinute())
    await takeLook(db, { key: `join-look:${who.id}`, period: hourOf(), userId: who.id }, LOOK_HOUR_USER, untilHour())
    return
  }
  await takeLook(db, networkCounterAt("join-look-minute", ip, minuteOf()), LOOK_MINUTE, untilMinute())
  await takeLook(db, networkCounterAt("join-look-hour", ip, hourOf()), LOOK_HOUR, untilHour())
}

async function sameLookTime(started: number, slow: boolean) {
  const wait = (slow ? LOOK_SLOW_MS : LOOK_MS) - (Date.now() - started)
  if (wait > 0) await pause(wait)
}

const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)]).join("")
const isValid = () => gt(joinCode.endsAt, new Date())

/** The host's code for an itinerary: the same one until it ends, so one that was shared goes on working. */
invitations.post("/code", async (c) => {
  const { itineraryId } = await body(c, MakeCode)
  const userId = c.var.user.id
  await needHosting(c.var.db, userId)
  const made = await c.var.db.transaction(async (tx) => {
    await lockUser(tx, userId)
    const [trip] = await tx.select({ id: itinerary.id }).from(itinerary).where(and(eq(itinerary.id, itineraryId), eq(itinerary.userId, userId))).for("update")
    if (!trip) throw notFound("itinerary")
    const [now] = await tx.select().from(joinCode).where(and(eq(joinCode.itineraryId, itineraryId), isValid()))
    if (now) return now
    await tx.delete(joinCode).where(eq(joinCode.itineraryId, itineraryId))
    for (let tries = 0; tries < 5; tries++) {
      const [row] = await tx.insert(joinCode).values({ itineraryId, code: newCode(), endsAt: new Date(Date.now() + CODE_LASTS_MS) }).onConflictDoNothing().returning()
      if (row) return row
    }
    throw new ApiFailure("internal", "Couldn't make a code. Try again.")
  })
  return c.json({ code: made.code, endsAt: made.endsAt.toISOString() } satisfies JoinCode)
})

/** The itinerary a code is for. Every try counts before it's checked, so many at once don't get past the limit; a right one is given back. */
async function tripWith(c: Context<Env>, code: string) {
  const { db } = c.var
  const who = c.var.user as typeof c.var.user | undefined
  const counters = [
    ...(who ? [{ counter: { key: `join-code:${who.id}`, period: today(), userId: who.id }, max: WRONG_EACH }] : []),
    { counter: networkCounter("join-code-network", ipOf(c)), max: WRONG_NETWORK },
  ].flatMap(({ counter, max }) => (counter ? [{ counter, max }] : []))
  for (const { counter, max } of counters) if (!(await countOne(db, counter, max))) throw new ApiFailure("limit_reached", "Too many wrong codes today. Try again tomorrow.")
  const [found] = await db.select({ id: joinCode.itineraryId }).from(joinCode).where(and(eq(joinCode.code, code), isValid()))
  if (!found) throw goneInvite()
  for (const { counter } of counters) await uncountOne(db, counter)
  return found.id
}

/** The code still opens this itinerary, after the host and the trip are locked. */
async function stillOpen(tx: Tx, itineraryId: string, code: string) {
  const [found] = await tx.select({ id: joinCode.itineraryId }).from(joinCode).where(and(eq(joinCode.itineraryId, itineraryId), eq(joinCode.code, code), isValid()))
  if (!found) throw goneInvite()
}

invitations.post("/code/look", async (c) => {
  const started = Date.now()
  const { code } = await body(c, UseCode)
  await limitLook(c)
  const slow = (await countOf(c.var.db, failedLooks())) >= LOOK_FAILED_HOUR
  let invitation: Invitation | null = null
  try {
    const id = await tripWith(c, code)
    const [found] = await c.var.db.transaction((tx) => describe(tx, [id]), { isolationLevel: "repeatable read", accessMode: "read only" })
    invitation = found ?? null
  } catch (e) {
    if (!(e instanceof ApiFailure && e.code === "not_found")) throw e
    const allowed = await countOne(c.var.db, failedLooks(), LOOK_FAILED_HOUR)
    if (slow || !allowed) {
      await sameLookTime(started, true)
      throw new ApiFailure("too_many", LOOK_BUSY, untilHour())
    }
  }
  await sameLookTime(started, slow)
  return c.json({ invitation } satisfies LookedUp)
})

invitations.post("/code/join", async (c) => {
  const { code } = await body(c, UseCode)
  const id = await tripWith(c, code)
  let joined = false
  try {
    joined = await c.var.db.transaction((tx) => join(tx, id, c.var.user.id, (inner) => stillOpen(inner, id, code)))
  } catch (e) {
    if (e instanceof ApiFailure && e.code === "not_found") throw goneInvite()
    throw e
  }
  if (joined) afterwards(signal(c.var.db, id, c.var.user.id))
  return c.body(null, 204)
})
