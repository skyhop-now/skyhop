import { randomInt } from "node:crypto"
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { Hono, type Context } from "hono"
import type { z } from "zod"
import { CODE_CHARACTERS, CODE_LENGTH, FindPerson, Id, LIMITS, MakeCode, SendInvitation, UseCode, type FoundPerson, type Invitation, type JoinCode, type LiveTicket } from "../../shared/api.js"
import type { Db, Tx } from "../db/client.js"
import { category, itinerary, joinCode, member, user } from "../db/schema.js"
import { afterwards, ApiFailure, body, ipOf, notFound, type Env } from "../http.js"
import { inboxFor, signal, tell } from "../live.js"
import { theirs, toPerson } from "../members.js"
import { bumpIfEditabilityMoved, changeable, hearsAtOnce, needHosting, needPlaceWith, networkCounter } from "../plans.js"
import { lockUser } from "../session.js"
import { touch } from "./itineraries.js"
import { countOne, dailyLimit, DAY_MS, today, uncountOne } from "../usage.js"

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

/** Joins it, unless they're in it or it's theirs. Whoever wasn't invited needs a free place. Says whether they're new in it. */
async function join(tx: Tx, itineraryId: string, userId: string) {
  const mine = and(eq(member.itineraryId, itineraryId), eq(member.userId, userId))
  const [trip] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, itineraryId)).for("update")
  if (!trip) throw notFound("itinerary")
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
    const was = await changeable(tx, host.id)
    await tx.insert(member).values({ itineraryId, userId: guest.id })
    await bumpIfEditabilityMoved(tx, host.id, was)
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
    const [opening] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, id.data))
    if (!opening) throw notFound("invitation")
    // Host first, then the guest, matching changing() and syncPlan.
    await lockUser(tx, opening.hostId)
    if (userId !== opening.hostId) await lockUser(tx, userId)
    const [invited] = await tx.select({ id: member.userId }).from(member).where(and(eq(member.itineraryId, id.data), eq(member.userId, userId)))
    if (!invited) throw notFound("invitation")
    return join(tx, id.data, userId)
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
      const [opening] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, id.data))
      if (!opening) return false
      await lockUser(tx, opening.hostId)
      if (c.var.user.id !== opening.hostId) await lockUser(tx, c.var.user.id)
      const [found] = await tx.select({ id: member.itineraryId }).from(member).where(waiting)
      if (!found) return false
      const was = await changeable(tx, opening.hostId)
      // So the host's app sees that it may not be a group any more.
      await touch(tx, id.data)
      await tx.delete(member).where(waiting)
      await bumpIfEditabilityMoved(tx, opening.hostId, was)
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
    const was = await changeable(tx, userId)
    await tx.delete(joinCode).where(eq(joinCode.itineraryId, itineraryId))
    for (let tries = 0; tries < 5; tries++) {
      const [row] = await tx.insert(joinCode).values({ itineraryId, code: newCode(), endsAt: new Date(Date.now() + CODE_LASTS_MS) }).onConflictDoNothing().returning()
      if (row) {
        await bumpIfEditabilityMoved(tx, userId, was)
        return row
      }
    }
    throw new ApiFailure("internal", "Couldn't make a code. Try again.")
  })
  return c.json({ code: made.code, endsAt: made.endsAt.toISOString() } satisfies JoinCode)
})

/** The itinerary a code is for. Every try counts before it's checked, so many at once don't get past the limit; a right one is given back. */
async function tripWith(c: Context<Env>, code: string) {
  const { db, user: who } = c.var
  const counters = [
    { counter: { key: `join-code:${who.id}`, period: today(), userId: who.id }, max: WRONG_EACH },
    { counter: networkCounter("join-code-network", ipOf(c)), max: WRONG_NETWORK },
  ].flatMap(({ counter, max }) => (counter ? [{ counter, max }] : []))
  for (const { counter, max } of counters) if (!(await countOne(db, counter, max))) throw new ApiFailure("limit_reached", "Too many wrong codes today. Try again tomorrow.")
  const [found] = await db.select({ id: joinCode.itineraryId }).from(joinCode).where(and(eq(joinCode.code, code), isValid()))
  if (!found) throw notFound("code")
  for (const { counter } of counters) await uncountOne(db, counter)
  return found.id
}

invitations.post("/code/look", async (c) => {
  const { code } = await body(c, UseCode)
  const id = await tripWith(c, code)
  const [found] = await c.var.db.transaction((tx) => describe(tx, [id]), { isolationLevel: "repeatable read", accessMode: "read only" })
  if (!found) throw notFound("code")
  return c.json(found satisfies Invitation)
})

invitations.post("/code/join", async (c) => {
  const { code } = await body(c, UseCode)
  const id = await tripWith(c, code)
  const joined = await c.var.db.transaction(async (tx) => {
    const [opening] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(eq(itinerary.id, id))
    if (!opening) throw notFound("code")
    await lockUser(tx, opening.hostId)
    if (c.var.user.id !== opening.hostId) await lockUser(tx, c.var.user.id)
    return join(tx, id, c.var.user.id)
  })
  if (joined) afterwards(signal(c.var.db, id, c.var.user.id))
  return c.body(null, 204)
})
