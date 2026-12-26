import { and, asc, count, eq, inArray, isNull, max, ne, sql } from "drizzle-orm"
import { Hono, type Context } from "hono"
import {
  ApplyRoute,
  Category,
  CreateDay,
  CreateItinerary,
  CreatePlace,
  FIRST_CATEGORIES,
  FIRST_DISPLAY,
  Id,
  LIMITS,
  ReorderCategories,
  ReorderDays,
  ReorderPlaces,
  ReorderStops,
  Trip,
  UpdateCategory,
  UpdateDay,
  UpdateItinerary,
  UpdatePlace,
  type Day,
  type FullItinerary,
  type ItineraryList,
  type ItinerarySummary,
  type ItineraryVersion,
  type LiveTicket,
  type MemberList,
} from "../../shared/api.js"
import type { Tx } from "../db/client.js"
import { category, day, dayStop, itinerary, joinCode, member, place, presence, travelLeg, userSettings } from "../db/schema.js"
import { afterwards, ApiFailure, body, notFound, type Env } from "../http.js"
import { signal, tell, ticketFor, watched } from "../live.js"
import { peopleIn, theirs } from "../members.js"
import { bumpIfEditabilityMoved, changeable, hearsAtOnce, keptTripIds, needChangeable, needRoomForTrip } from "../plans.js"
import { lockUser } from "../session.js"
import { checkRoom, checkTrip, insertLegs, insertStops, insertTrip, loadDays, loadTrip, placeRow, toCategory, toPlace } from "./trip-data.js"

type Row = typeof itinerary.$inferSelect
type Param = "id" | "categoryId" | "placeId" | "dayId"

const WHAT: Record<Param, string> = { id: "itinerary", categoryId: "category", placeId: "place", dayId: "day" }

/** An id from the address. One that couldn't have been saved doesn't exist. */
function param(c: Context<Env>, name: Param) {
  const id = Id.safeParse(c.req.param(name))
  if (!id.success) throw notFound(WHAT[name])
  return id.data
}

const limitReached = (max: number, what: string) => new ApiFailure("limit_reached", `You can have up to ${max} ${what}.`)

/** Several reads that all see the same moment. */
const reading = <T>(c: Context<Env>, read: (tx: Tx) => Promise<T>) =>
  c.var.db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" })

/** The changes that moved the itinerary's version, which the others should hear about. */
const touched = new WeakSet<Tx>()

/**
 * Runs a change to the itinerary in the address, one at a time, and undoes it if there's no room for it. One that the
 * host's plan doesn't keep is refused, unless it's only about how someone left it (`isOnlyView`).
 */
async function changing<T>(c: Context<Env>, change: (tx: Tx, row: Row) => Promise<T>, isOnlyView = false) {
  const id = param(c, "id")
  const userId = c.var.user.id
  let moved = false
  const answer = await c.var.db.transaction(async (tx) => {
    const mine = and(eq(itinerary.id, id), theirs(tx, userId))
    // It takes the host's room, whoever changes it, so everyone waits for the host's other changes.
    const [found] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(mine)
    if (!found) throw notFound("itinerary")
    await lockUser(tx, found.hostId)
    const [row] = await tx.select().from(itinerary).where(mine).for("update")
    if (!row) throw notFound("itinerary")
    if (!isOnlyView) await needChangeable(tx, row.userId, id, userId)
    const answer = await change(tx, row)
    if (c.req.method !== "DELETE") await checkRoom(tx, row.userId, id)
    moved = touched.has(tx)
    return answer
  })
  // Only once it's saved, or they'd load what was there before.
  if (moved) afterwards(signal(c.var.db, id, userId))
  return answer
}

/** Saves that the itinerary changed, or who is in it. Always moves forward, even for two changes in the same millisecond. */
export async function touch(tx: Tx, id: string, fields: Partial<Pick<Row, "name" | "budget">> = {}) {
  const updatedAt = sql`greatest(clock_timestamp(), ${itinerary.updatedAt} + interval '1 millisecond')`
  const [row] = await tx.update(itinerary).set({ ...fields, updatedAt }).where(eq(itinerary.id, id)).returning()
  touched.add(tx)
  return row
}

const asGuest = (id: string, userId: string) => and(eq(member.itineraryId, id), eq(member.userId, userId))

/** How a guest left it. The host's is in the itinerary itself. */
async function displayFor(tx: Tx, row: Row, userId: string) {
  if (row.userId === userId) return row.display
  const [guest] = await tx.select({ display: member.display }).from(member).where(asGuest(row.id, userId))
  return guest?.display ?? FIRST_DISPLAY
}

/** Everyone has their own tab and filters, so a guest's never move the host's. */
async function saveDisplay(tx: Tx, row: Row, userId: string, display: Row["display"]) {
  if (row.userId === userId) await tx.update(itinerary).set({ display }).where(eq(itinerary.id, row.id))
  else await tx.update(member).set({ display }).where(asGuest(row.id, userId))
}

const full = async (tx: Tx, row: Row, userId: string): Promise<FullItinerary> => fullOf(tx, { ...row, display: await displayFor(tx, row, userId) })

const fullOf = async (tx: Tx, { id, name, display, budget, createdAt, updatedAt }: Row): Promise<FullItinerary> => ({
  id,
  name,
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
  ...(await loadTrip(tx, id)),
  ...(budget && { budget }),
  display,
})

/** Someone's itineraries, oldest first, or only one of them. */
async function summaries(tx: Tx, userId: string, id?: string): Promise<ItinerarySummary[]> {
  const rows = await tx
    .select({
      id: itinerary.id,
      name: itinerary.name,
      placeCount: sql<number>`(select count(*)::int from "place" where "place"."itinerary_id" = "itinerary"."id")`,
      dayCount: sql<number>`(select count(*)::int from "day" where "day"."itinerary_id" = "itinerary"."id")`,
      createdAt: itinerary.createdAt,
      updatedAt: itinerary.updatedAt,
      hostId: itinerary.userId,
      shared: sql<boolean>`(exists (select 1 from "member" where "member"."itinerary_id" = "itinerary"."id") or exists (select 1 from "join_code" where "join_code"."itinerary_id" = "itinerary"."id" and "join_code"."ends_at" > now()))`,
    })
    .from(itinerary)
    .where(and(theirs(tx, userId), id === undefined ? undefined : eq(itinerary.id, id)))
    .orderBy(asc(itinerary.createdAt), asc(itinerary.id))
  // Asked once for each host, which is nearly always only them.
  const kept = new Map<string, Set<string> | null>()
  for (const { hostId } of rows) if (!kept.has(hostId)) kept.set(hostId, await changeable(tx, hostId))
  return rows.map(({ hostId, shared, ...r }) => ({
    ...r,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    ...(shared && { role: hostId === userId ? ("host" as const) : ("guest" as const) }),
    ...(kept.get(hostId)?.has(r.id) === false && { readOnly: true as const }),
  }))
}

async function currentIdOf(tx: Tx, userId: string) {
  const [settings] = await tx.select({ id: userSettings.currentItineraryId }).from(userSettings).where(eq(userSettings.userId, userId))
  return settings?.id ?? null
}

const setCurrent = (tx: Tx, userId: string, currentItineraryId: string) =>
  tx.insert(userSettings).values({ userId, currentItineraryId }).onConflictDoUpdate({ target: userSettings.userId, set: { currentItineraryId } })

/** Where the next category, place or day goes, if there's room for it. */
async function nextPosition(tx: Tx, table: typeof category | typeof place | typeof day, itineraryId: string, limit: number, what: string) {
  const [{ used, last }] = await tx.select({ used: count(), last: max(table.position) }).from(table).where(eq(table.itineraryId, itineraryId))
  if (used >= limit) throw limitReached(limit, `${what} in an itinerary`)
  return (last ?? -1) + 1
}

async function needCategory(tx: Tx, itineraryId: string, id: string) {
  const [found] = await tx.select({ id: category.id }).from(category).where(and(eq(category.itineraryId, itineraryId), eq(category.id, id)))
  if (!found) throw new ApiFailure("bad_request", "This category doesn't exist.")
}

async function needPlaces(tx: Tx, itineraryId: string, ids: string[]) {
  const wanted = [...new Set(ids)]
  const found = await tx.select({ id: place.id }).from(place).where(and(eq(place.itineraryId, itineraryId), inArray(place.id, wanted)))
  if (found.length < wanted.length) throw new ApiFailure("bad_request", "One of these places doesn't exist.")
}

async function oneDay(tx: Tx, itineraryId: string, id: string) {
  const [found] = await loadDays(tx, itineraryId, id)
  if (!found) throw notFound("day")
  return found
}

/** Puts all days or categories in this order. Any that aren't listed stay, at the end, and any that are gone are skipped. */
async function reorder(tx: Tx, table: typeof category | typeof day, itineraryId: string, listed: string[]) {
  const now = await tx.select({ id: table.id }).from(table).where(eq(table.itineraryId, itineraryId)).orderBy(asc(table.position), asc(table.id))
  const here = new Set(now.map((x) => x.id))
  const order = [...new Set([...listed.filter((id) => here.has(id)), ...here])]
  if (order.some((id, i) => now[i].id !== id)) {
    const to = sql.join(order.map((id, i) => sql`(${id}::text, ${i}::int)`), sql`, `)
    await tx.execute(sql`update ${table} set "position" = "to"."position" from (values ${to}) as "to" ("id", "position") where ${table.itineraryId} = ${itineraryId} and ${table.id} = "to"."id"`)
    await touch(tx, itineraryId)
  }
  return order
}

/** Adds a place to the end of days it isn't on yet. */
async function addToDays(tx: Tx, itineraryId: string, placeId: string, dayIds: string[]) {
  if (!dayIds.length) return
  const ends = await tx
    .select({ dayId: dayStop.dayId, used: count(), last: max(dayStop.position) })
    .from(dayStop)
    .where(and(eq(dayStop.itineraryId, itineraryId), inArray(dayStop.dayId, dayIds)))
    .groupBy(dayStop.dayId)
  if (ends.some((e) => e.used >= LIMITS.stops)) throw limitReached(LIMITS.stops, "places on a day")
  const lastOf = new Map(ends.map((e) => [e.dayId, e.last ?? -1]))
  await tx.insert(dayStop).values(dayIds.map((dayId) => ({ itineraryId, dayId, placeId, position: (lastOf.get(dayId) ?? -1) + 1 })))
}

/** Puts a day's stops in this order. One that isn't listed was added somewhere else meanwhile: it stays, at the end. */
async function orderStops(tx: Tx, itineraryId: string, { id: dayId, placeIds: current }: Day, listed: string[]) {
  const placeIds = [...new Set([...listed, ...current])]
  if (placeIds.length > LIMITS.stops) throw limitReached(LIMITS.stops, "places on a day")
  await tx.delete(dayStop).where(and(eq(dayStop.itineraryId, itineraryId), eq(dayStop.dayId, dayId)))
  await insertStops(tx, itineraryId, [{ id: dayId, placeIds }])
}

export const itineraries = new Hono<Env>()

// ---- Itineraries ----

itineraries.get("/", async (c) => {
  const userId = c.var.user.id
  const list = await reading(c, async (tx) => ({ currentId: await currentIdOf(tx, userId), itineraries: await summaries(tx, userId), keptTripIds: await keptTripIds(tx, userId) }))
  return c.json(list satisfies ItineraryList)
})

itineraries.post("/", async (c) => {
  const { id, name, trip, open } = await body(c, CreateItinerary)
  if (trip) checkTrip(trip)
  const userId = c.var.user.id
  const { created, answer } = await c.var.db.transaction(async (tx) => {
    await lockUser(tx, userId)
    const taken = new ApiFailure("conflict", "This id is already used.")
    const [existing] = await tx.select().from(itinerary).where(eq(itinerary.id, id))
    if (existing) {
      if (existing.userId !== userId) throw taken
      return { created: false, answer: await full(tx, existing, userId) }
    }
    const [{ used }] = await tx.select({ used: count() }).from(itinerary).where(eq(itinerary.userId, userId))
    await needRoomForTrip(tx, userId, used)
    // Someone else can still take the id in between.
    const [row] = await tx
      .insert(itinerary)
      .values({ id, userId, name, display: trip?.display ?? FIRST_DISPLAY, budget: trip?.budget })
      .onConflictDoNothing()
      .returning()
    if (!row) throw taken
    await insertTrip(tx, id, trip ?? { categories: FIRST_CATEGORIES, places: [], days: [] })
    await checkRoom(tx, userId, id)
    if (open) await setCurrent(tx, userId, id)
    return { created: true, answer: await full(tx, row, userId) }
  })
  return c.json(answer, created ? 201 : 200)
})

itineraries.get("/:id", async (c) => {
  const id = param(c, "id")
  const answer = await reading(c, async (tx) => {
    const [row] = await tx.select().from(itinerary).where(and(eq(itinerary.id, id), theirs(tx, c.var.user.id)))
    if (!row) throw notFound("itinerary")
    return full(tx, row, c.var.user.id)
  })
  return c.json(answer)
})

itineraries.patch("/:id", async (c) => {
  const { name, display, budget } = await body(c, UpdateItinerary)
  const userId = c.var.user.id
  // Their tab and filters are theirs, like a setting, also in a trip that can't be changed.
  const isOnlyView = name === undefined && budget === undefined
  const answer = await changing(c, async (tx, row) => {
    // A guest's own tab and filters are nothing for the others to load again.
    if (name !== undefined || budget !== undefined || (display && row.userId === userId)) await touch(tx, row.id, { name, budget })
    if (display) await saveDisplay(tx, row, userId, { ...(await displayFor(tx, row, userId)), ...display })
    const [summary] = await summaries(tx, userId, row.id)
    return summary
  }, isOnlyView)
  return c.json(answer)
})

itineraries.put("/:id/trip", async (c) => {
  const trip = await body(c, Trip)
  checkTrip(trip)
  const answer = await changing(c, async (tx, row) => {
    const { id } = row
    // Their places, stops and legs go with them.
    await tx.delete(day).where(eq(day.itineraryId, id))
    await tx.delete(category).where(eq(category.itineraryId, id))
    await insertTrip(tx, id, trip)
    await saveDisplay(tx, row, c.var.user.id, trip.display)
    return full(tx, await touch(tx, id, { budget: trip.budget ?? null }), c.var.user.id)
  })
  return c.json(answer)
})

itineraries.delete("/:id", async (c) => {
  const id = c.req.param("id")
  const userId = c.var.user.id
  let others = false
  let invited: string[] = []
  const currentId = await c.var.db.transaction(async (tx) => {
    const [opening] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(and(eq(itinerary.id, id), theirs(tx, userId)))
    // Host first, then the trip, matching changing() and syncPlan.
    await lockUser(tx, opening?.hostId ?? userId)
    if (opening && opening.hostId !== userId) await lockUser(tx, userId)
    const mine = await tx
      .select({ id: itinerary.id, hostId: itinerary.userId })
      .from(itinerary)
      .where(theirs(tx, userId))
      .orderBy(asc(itinerary.createdAt), asc(itinerary.id))
    const at = mine.findIndex((i) => i.id === id)
    // Already gone, or someone else's: the same answer either way, so a delete can be sent again.
    if (at < 0) return currentIdOf(tx, userId)
    const neighbour = mine[at + 1] ?? mine[at - 1]
    // With none left, deleting the row leaves nothing open.
    if (neighbour && (await currentIdOf(tx, userId)) === id) await setCurrent(tx, userId, neighbour.id)
    const hostId = mine[at].hostId
    const was = await changeable(tx, hostId)
    // Asked now: who has it open goes with the trip.
    others = await watched(tx, id, userId)
    // A guest only leaves it. It goes for everyone when its host deletes it.
    if (hostId !== userId) {
      // The host may be alone in it now, and then it isn't a group any more.
      await touch(tx, id)
      await tx.delete(member).where(asGuest(id, userId))
    } else {
      invited = (await tx.select({ userId: member.userId }).from(member).where(and(eq(member.itineraryId, id), isNull(member.joinedAt)))).map((m) => m.userId)
      await tx.delete(itinerary).where(and(eq(itinerary.id, id), eq(itinerary.userId, userId)))
    }
    await bumpIfEditabilityMoved(tx, hostId, was)
    return currentIdOf(tx, userId)
  })
  // The others see at once that it's gone, or that someone left.
  if (others) afterwards(signal(c.var.db, id, userId, { sure: true }))
  // An invitation to it that's still waiting goes from theirs.
  if (invited.length) afterwards(tell(c.var.db, invited))
  return c.json({ currentId })
})

/** Makes it only the host's again: everyone else is out, with those invited and the code. Doing it again changes nothing. */
itineraries.delete("/:id/people", async (c) => {
  const id = param(c, "id")
  const hostId = c.var.user.id
  let others = false
  let invited: string[] = []
  await c.var.db.transaction(async (tx) => {
    await lockUser(tx, hostId)
    // Joining locks it too, so nobody gets in meanwhile.
    const [row] = await tx.select({ id: itinerary.id }).from(itinerary).where(and(eq(itinerary.id, id), eq(itinerary.userId, hostId))).for("update")
    if (!row) throw notFound("itinerary")
    const was = await changeable(tx, hostId)
    // Asked now, as who has it open is forgotten below.
    others = await watched(tx, id, hostId)
    // For the host's other windows.
    await touch(tx, id)
    await tx.delete(joinCode).where(eq(joinCode.itineraryId, id))
    invited = (await tx.delete(member).where(eq(member.itineraryId, id)).returning()).flatMap((m) => (m.joinedAt ? [] : [m.userId]))
    await tx.delete(presence).where(eq(presence.itineraryId, id))
    await tx.update(userSettings).set({ currentItineraryId: null }).where(and(eq(userSettings.currentItineraryId, id), ne(userSettings.userId, hostId)))
    await bumpIfEditabilityMoved(tx, hostId, was)
  })
  // Their screens show at once that it's closed to them.
  if (others) afterwards(signal(c.var.db, id, hostId, { sure: true }))
  // And an invitation that's still waiting goes from theirs.
  if (invited.length) afterwards(tell(c.var.db, invited))
  return c.body(null, 204)
})

/** Asked every few seconds by everyone who has a shared one open, so it reads as little as possible. */
itineraries.get("/:id/version", async (c) => {
  const id = param(c, "id")
  const answer = await reading(c, async (tx) => {
    const [row] = await tx.select({ updatedAt: itinerary.updatedAt, hostId: itinerary.userId }).from(itinerary).where(and(eq(itinerary.id, id), theirs(tx, c.var.user.id)))
    if (!row) throw notFound("itinerary")
    const kept = await changeable(tx, row.hostId)
    return { updatedAt: row.updatedAt.toISOString(), ...(kept?.has(id) === false && { readOnly: true as const }) }
  })
  return c.json(answer satisfies ItineraryVersion)
})

/** How to hear at once that it changed, on Premium or in a Premium host's trip. Everyone else gets null, and goes on asking for the version. */
itineraries.get("/:id/live", async (c) => {
  const id = param(c, "id")
  const [row] = await c.var.db.select({ hostId: itinerary.userId }).from(itinerary).where(and(eq(itinerary.id, id), theirs(c.var.db, c.var.user.id)))
  if (!row) throw notFound("itinerary")
  const live = (await hearsAtOnce(c.var.db, c.var.user.id, row.hostId)) ? ticketFor(id) : null
  return c.json({ live } satisfies LiveTicket)
})

/** They have it open. Nothing in the trip changes, so `updatedAt` stays. */
itineraries.post("/:id/here", async (c) => {
  const id = param(c, "id")
  const userId = c.var.user.id
  const people = await c.var.db.transaction(async (tx) => {
    const [row] = await tx.select({ hostId: itinerary.userId }).from(itinerary).where(and(eq(itinerary.id, id), theirs(tx, userId)))
    if (!row) throw notFound("itinerary")
    const seenAt = sql`now()`
    await tx.insert(presence).values({ itineraryId: id, userId, seenAt }).onConflictDoUpdate({ target: [presence.itineraryId, presence.userId], set: { seenAt } })
    return peopleIn(tx, id, row.hostId, userId)
  })
  return c.json({ people } satisfies MemberList)
})

// ---- Categories ----

itineraries.post("/:id/categories", async (c) => {
  const added = await body(c, Category)
  const { created, answer } = await changing(c, async (tx, { id }) => {
    const [existing] = await tx.select().from(category).where(and(eq(category.itineraryId, id), eq(category.id, added.id)))
    if (existing) return { created: false, answer: toCategory(existing) }
    const position = await nextPosition(tx, category, id, LIMITS.categories, "categories")
    const [row] = await tx.insert(category).values({ ...added, itineraryId: id, position }).returning()
    await touch(tx, id)
    return { created: true, answer: toCategory(row) }
  })
  return c.json(answer, created ? 201 : 200)
})

itineraries.patch("/:id/categories/:categoryId", async (c) => {
  const patch = await body(c, UpdateCategory)
  const categoryId = param(c, "categoryId")
  const answer = await changing(c, async (tx, { id }) => {
    const here = and(eq(category.itineraryId, id), eq(category.id, categoryId))
    const isChange = Object.keys(patch).length > 0
    const [row] = isChange ? await tx.update(category).set(patch).where(here).returning() : await tx.select().from(category).where(here)
    if (!row) throw notFound("category")
    if (isChange) await touch(tx, id)
    return toCategory(row)
  })
  return c.json(answer)
})

itineraries.delete("/:id/categories/:categoryId", async (c) => {
  const categoryId = param(c, "categoryId")
  await changing(c, async (tx, { id }) => {
    const gone = await tx.delete(category).where(and(eq(category.itineraryId, id), eq(category.id, categoryId))).returning({ id: category.id })
    if (gone.length) await touch(tx, id)
  })
  return c.body(null, 204)
})

itineraries.put("/:id/categories", async (c) => {
  const { categoryIds } = await body(c, ReorderCategories)
  return c.json({ categoryIds: await changing(c, (tx, { id }) => reorder(tx, category, id, categoryIds)) })
})

itineraries.put("/:id/categories/:categoryId/places", async (c) => {
  const { placeIds: listed } = await body(c, ReorderPlaces)
  const categoryId = param(c, "categoryId")
  const placeIds = await changing(c, async (tx, { id }) => {
    const [found] = await tx.select({ id: category.id }).from(category).where(and(eq(category.itineraryId, id), eq(category.id, categoryId)))
    if (!found) throw notFound("category")
    const now = await tx.select({ id: place.id, position: place.position }).from(place).where(and(eq(place.itineraryId, id), eq(place.categoryId, categoryId))).orderBy(asc(place.position), asc(place.id))
    const here = new Set(now.map((p) => p.id))
    const order = [...new Set([...listed.filter((x) => here.has(x)), ...here])]
    // They swap the positions they have, so nothing moves in the other categories.
    const moved = order.flatMap((placeId, i) => (now[i].id === placeId ? [] : [{ placeId, position: now[i].position }]))
    if (moved.length) {
      const to = sql.join(moved.map((m) => sql`(${m.placeId}::text, ${m.position}::int)`), sql`, `)
      await tx.execute(sql`update "place" set "position" = "to"."position" from (values ${to}) as "to" ("id", "position") where "place"."itinerary_id" = ${id} and "place"."id" = "to"."id"`)
      await touch(tx, id)
    }
    return order
  })
  return c.json({ placeIds })
})

// ---- Places ----

itineraries.post("/:id/places", async (c) => {
  const { place: added, dayIds: listed } = await body(c, CreatePlace)
  const dayIds = [...new Set(listed)]
  const { created, answer } = await changing(c, async (tx, { id }) => {
    const [existing] = await tx.select().from(place).where(and(eq(place.itineraryId, id), eq(place.id, added.id)))
    if (existing) return { created: false, answer: toPlace(existing) }
    await needCategory(tx, id, added.categoryId)
    // One may have been deleted on another device. The place matters more, so it's saved without it.
    const days = await tx.select({ id: day.id }).from(day).where(and(eq(day.itineraryId, id), inArray(day.id, dayIds)))
    const position = await nextPosition(tx, place, id, LIMITS.places, "places")
    const [row] = await tx.insert(place).values(placeRow(id, added, position)).returning()
    await addToDays(tx, id, added.id, days.map((d) => d.id))
    await touch(tx, id)
    return { created: true, answer: toPlace(row) }
  })
  return c.json(answer, created ? 201 : 200)
})

itineraries.patch("/:id/places/:placeId", async (c) => {
  const patch = await body(c, UpdatePlace)
  const placeId = param(c, "placeId")
  const answer = await changing(c, async (tx, { id }) => {
    const here = and(eq(place.itineraryId, id), eq(place.id, placeId))
    const [existing] = await tx.select().from(place).where(here)
    if (!existing) throw notFound("place")
    if (!Object.keys(patch).length) return toPlace(existing)
    if (patch.categoryId !== undefined) await needCategory(tx, id, patch.categoryId)
    const [row] = await tx.update(place).set(patch).where(here).returning()
    await touch(tx, id)
    return toPlace(row)
  })
  return c.json(answer)
})

itineraries.delete("/:id/places/:placeId", async (c) => {
  const placeId = param(c, "placeId")
  /** What takes over from it. If that couldn't be saved, this one has to stay. */
  const instead = c.req.query("instead")
  await changing(c, async (tx, { id }) => {
    if (instead !== undefined) {
      const [heir] = Id.safeParse(instead).success ? await tx.select({ id: place.id }).from(place).where(and(eq(place.itineraryId, id), eq(place.id, instead))) : []
      if (!heir) throw notFound("place")
    }
    const gone = await tx.delete(place).where(and(eq(place.itineraryId, id), eq(place.id, placeId))).returning({ id: place.id })
    if (gone.length) await touch(tx, id)
  })
  return c.body(null, 204)
})

// ---- Days ----

itineraries.put("/:id/days", async (c) => {
  const { dayIds } = await body(c, ReorderDays)
  return c.json({ dayIds: await changing(c, (tx, { id }) => reorder(tx, day, id, dayIds)) })
})

itineraries.post("/:id/days", async (c) => {
  const added = await body(c, CreateDay)
  const { created, answer } = await changing(c, async (tx, { id }) => {
    const [existing] = await loadDays(tx, id, added.id)
    if (existing) return { created: false, answer: existing }
    const position = await nextPosition(tx, day, id, LIMITS.days, "days")
    await tx.insert(day).values({ ...added, date: added.date || null, itineraryId: id, position })
    await touch(tx, id)
    return { created: true, answer: await oneDay(tx, id, added.id) }
  })
  return c.json(answer, created ? 201 : 200)
})

itineraries.patch("/:id/days/:dayId", async (c) => {
  const { name, date } = await body(c, UpdateDay)
  const dayId = param(c, "dayId")
  const answer = await changing(c, async (tx, { id }) => {
    if (name !== undefined || date !== undefined) {
      const changed = await tx
        .update(day)
        .set({ name, date: date === "" ? null : date })
        .where(and(eq(day.itineraryId, id), eq(day.id, dayId)))
        .returning({ id: day.id })
      if (changed.length) await touch(tx, id)
    }
    return oneDay(tx, id, dayId)
  })
  return c.json(answer)
})

itineraries.delete("/:id/days/:dayId", async (c) => {
  const dayId = param(c, "dayId")
  await changing(c, async (tx, { id }) => {
    const gone = await tx.delete(day).where(and(eq(day.itineraryId, id), eq(day.id, dayId))).returning({ id: day.id })
    if (gone.length) await touch(tx, id)
  })
  return c.body(null, 204)
})

// ---- Stops ----
// Travel legs stay when stops move or go: they only show between the two places they join, so undoing brings them back.

itineraries.put("/:id/days/:dayId/stops/:placeId", async (c) => {
  const dayId = param(c, "dayId")
  const placeId = param(c, "placeId")
  const answer = await changing(c, async (tx, { id }) => {
    const { placeIds } = await oneDay(tx, id, dayId)
    if (!placeIds.includes(placeId)) {
      const [found] = await tx.select({ id: place.id }).from(place).where(and(eq(place.itineraryId, id), eq(place.id, placeId)))
      if (!found) throw notFound("place")
      await addToDays(tx, id, placeId, [dayId])
      await touch(tx, id)
    }
    return oneDay(tx, id, dayId)
  })
  return c.json(answer)
})

itineraries.delete("/:id/days/:dayId/stops/:placeId", async (c) => {
  const dayId = param(c, "dayId")
  const placeId = param(c, "placeId")
  await changing(c, async (tx, { id }) => {
    const gone = await tx
      .delete(dayStop)
      .where(and(eq(dayStop.itineraryId, id), eq(dayStop.dayId, dayId), eq(dayStop.placeId, placeId)))
      .returning({ id: dayStop.placeId })
    if (gone.length) await touch(tx, id)
  })
  return c.body(null, 204)
})

itineraries.put("/:id/days/:dayId/stops", async (c) => {
  const { placeIds } = await body(c, ReorderStops)
  const dayId = param(c, "dayId")
  const answer = await changing(c, async (tx, { id }) => {
    const now = await oneDay(tx, id, dayId)
    await needPlaces(tx, id, placeIds)
    await orderStops(tx, id, now, placeIds)
    await touch(tx, id)
    return oneDay(tx, id, dayId)
  })
  return c.json(answer)
})

itineraries.put("/:id/days/:dayId/route", async (c) => {
  const { placeIds, legs } = await body(c, ApplyRoute)
  const dayId = param(c, "dayId")
  const answer = await changing(c, async (tx, { id }) => {
    const now = await oneDay(tx, id, dayId)
    await needPlaces(tx, id, [...placeIds, ...legs.flatMap((l) => [l.fromId, l.toId])])
    await orderStops(tx, id, now, placeIds)
    await tx.delete(travelLeg).where(and(eq(travelLeg.itineraryId, id), eq(travelLeg.dayId, dayId)))
    await insertLegs(tx, id, [{ id: dayId, legs }])
    await touch(tx, id)
    return oneDay(tx, id, dayId)
  })
  return c.json(answer)
})
