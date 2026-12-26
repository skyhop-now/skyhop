import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm"
import { LIMITS, TRIP_DAYS, TRIP_DAYS_FREE, type Access, type Plan } from "../shared/api.js"
import type { Db, Tx } from "./db/client.js"
import { itinerary, joinCode, keptTrip, member, subscription, user } from "./db/schema.js"
import { mustConfirm } from "./confirm.js"
import { ApiFailure } from "./http.js"
import { count } from "./metrics.js"
import { canPay, paidBy } from "./polar.js"
import { lockUser } from "./session.js"
import { countOf, countOne, inbox, scrambled, today, uncountOne } from "./usage.js"

/** Google Maps is paid for each place that's looked up, in the browser, where nothing counts it. So Free gets OpenStreetMap, and fewer days from Sky, whose places are found on Google. */
type Maps = { maps: Access["maps"]; ratings: boolean; /** The most days Sky plans at once. */ tripDays: number }
const GOOGLE_MAPS: Maps = { maps: "google", ratings: true, tripDays: TRIP_DAYS }
const OPEN_MAPS: Maps = { maps: "open", ratings: false, tripDays: TRIP_DAYS_FREE }

/**
 * What each plan allows. The server decides it for every request from its own tables: nothing the browser sends has a say,
 * and what the app hides or shows is only a courtesy. Prices and promises are in src/landing/pricing.tsx.
 */
type Rules = {
  /** Trips of their own that they can add to and change. Those they joined as a guest don't count. */
  trips: number
  /** People in a trip they host, themselves and those invited included. 0: they can't host, only join. */
  people: number
  /** Hears about others' changes at once, not by asking. A host's also counts for everyone in their trip. */
  live: boolean
  /** Questions for Sky. Null: as many as they like. */
  sky: { max: number; per: "once" | "day" | "month" } | null
} & Maps

const PLANS: Record<Plan, Rules> = {
  free: { trips: 1, people: 0, live: false, sky: { max: 1, per: "once" }, ...OPEN_MAPS },
  plus: { trips: LIMITS.itineraries, people: LIMITS.people, live: false, sky: { max: 100, per: "month" }, ...GOOGLE_MAPS },
  premium: { trips: LIMITS.itineraries, people: LIMITS.peoplePremium, live: true, sky: null, ...GOOGLE_MAPS },
}

/** Until the plans start, everyone can save, host and ask this much. */
const BEFORE: Rules = { trips: LIMITS.itineraries, people: LIMITS.people, live: false, sky: { max: 30, per: "day" }, ...GOOGLE_MAPS }
/** For every plan, also Premium. Nobody types this fast: it stops programs, which would cost a lot very quickly. */
const PER_HOUR = 60
/** The same for a whole day, far more than planning a trip takes. */
const PER_DAY = 200
/** Free tries from one network in a day. Someone could otherwise make account after account. */
const TRIES_PER_NETWORK = 5
/** The same before the plans start, when each account may ask more. */
const PER_NETWORK_BEFORE = 60
/** Questions in a day from everyone who doesn't pay, together. Each costs us about 5 cents, or a few times that when it's as long as sky.ts allows, and new accounts and networks are easy to get. */
const UNPAID_PER_DAY = 200

const ONE_TRIP = "Free keeps one itinerary. Get Plus or Premium for more."
const NOT_THIS_ONE = "Free keeps one itinerary. Choose which one stays editable, or get Plus or Premium to change this one."
const HOST_NOT_THIS_ONE = "This itinerary can't be changed until its host's plan keeps it. You can still read and export it."
const NO_HOSTING = "Get Plus or Premium to invite people to your itinerary."
const HOST_FULL = "This itinerary's host can't add anyone right now."
const TRIED = "You've used your free try with Sky. Get Plus or Premium to keep asking."
const MONTH_USED = "You've reached this month's limit for Sky. It starts again next month, and Premium has no limit."
const DAY_USED = "That's a lot of questions for one day. Try again tomorrow."
const HOUR_USED = "That's a lot of questions in one hour. Try again a little later."
const NETWORK_USED = "Too many free tries from this network today. Try again tomorrow."
const UNCONFIRMED = "Confirm your email address to ask Sky."
const UNPAID_USED = "Sky has answered a lot of free questions today. Try again tomorrow."

/** SKYHOP_PLANS turns the plans on. Anything that isn't clearly "off" does, so a typing mistake never gives them away. */
const plansOn = () => !["", "off", "false", "no", "0"].includes((process.env.SKYHOP_PLANS ?? "").trim().toLowerCase())

/** Whether people can buy a plan here. */
export const sellsPlans = () => plansOn() && canPay()

/** How long a plan goes on after it should have been paid again, if Polar's message about that doesn't come. */
const LATE_MS = 3 * 86_400_000
/** After a paid plan ends, existing trips stay editable this long. Creating, hosting, maps and Sky follow Free at once. */
export const GRACE_MS = 14 * 86_400_000

type Has = { plan: Plan; endsAt: Date | null; renewsAt: Date | null; paid: boolean }

/** Without a row, or once it has ended, someone is on Free. */
async function planOf(db: Db | Tx, userId: string): Promise<Has> {
  const [found] = await db
    .select({ plan: subscription.plan, endsAt: subscription.endsAt, renewsAt: subscription.renewsAt, polarId: subscription.polarId })
    .from(subscription)
    .where(
      and(
        eq(subscription.userId, userId),
        isNull(subscription.endedAt),
        or(isNull(subscription.endsAt), gt(subscription.endsAt, new Date())),
        or(isNull(subscription.renewsAt), gt(subscription.renewsAt, new Date(Date.now() - LATE_MS))),
      ),
    )
  if (!found) return { plan: "free", endsAt: null, renewsAt: null, paid: false }
  const { polarId, ...rest } = found
  return { ...rest, paid: polarId !== null }
}

/** When their paid plan ended, from the stored time or from `ends_at` once that has passed. Evaluated at read time. */
async function planEndedAt(db: Db | Tx, userId: string): Promise<Date | null> {
  const [row] = await db.select({ endedAt: subscription.endedAt, endsAt: subscription.endsAt }).from(subscription).where(eq(subscription.userId, userId))
  if (!row) return null
  if (row.endedAt) return row.endedAt
  if (row.endsAt && row.endsAt.getTime() <= Date.now()) return row.endsAt
  return null
}

/** Until this moment, trips they already have stay as editable as on the plan that ended. */
export async function graceUntil(db: Db | Tx, userId: string): Promise<Date | null> {
  if (!plansOn()) return null
  if ((await planOf(db, userId)).plan !== "free") return null
  const ended = await planEndedAt(db, userId)
  if (!ended) return null
  const until = new Date(ended.getTime() + GRACE_MS)
  return until.getTime() > Date.now() ? until : null
}

/**
 * Makes someone's plan what Polar says they pay for. The only place that writes to `subscription`. A plan we gave them
 * ourselves stays, unless they pay for one. Two at once wait for each other, so an older answer can't win.
 */
export async function syncPlan(db: Db, userId: string) {
  let before: PaidPlan | undefined
  let now: PaidPlan | null = null
  const isThere = await db.transaction(async (tx) => {
    const [found] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userId))
    if (!found) return false
    await lockUser(tx, userId)
    const paid = await paidBy(userId)
    ;[before] = await tx.select({ plan: subscription.plan, endsAt: subscription.endsAt }).from(subscription).where(and(eq(subscription.userId, userId), isNotNull(subscription.polarId)))
    now = paid
    const was = await changeable(tx, userId)
    if (!paid) {
      // Keep the row so the grace period has a start. The first message wins: a retry must not move ended_at.
      await tx
        .update(subscription)
        .set({
          endedAt: sql`coalesce(${subscription.endedAt}, ${subscription.endsAt}, now())`,
          endsAt: sql`coalesce(${subscription.endsAt}, now())`,
          polarId: null,
          renewsAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(subscription.userId, userId), isNotNull(subscription.polarId)))
    } else {
      const set = { plan: paid.plan, endsAt: paid.endsAt, renewsAt: paid.renewsAt, polarId: paid.id, endedAt: null, updatedAt: new Date() }
      await tx.insert(subscription).values({ userId, ...set }).onConflictDoUpdate({ target: subscription.userId, set })
    }
    await bumpIfEditabilityMoved(tx, userId, was)
    return true
  })
  if (isThere) countPlan(userId, before, now)
  // They deleted their account with the payment page still open.
  if (!isThere && (await paidBy(userId))) console.error("polar: someone pays for an account that's gone. Cancel and refund it in Polar.")
}

type PaidPlan = { plan: Plan; endsAt: Date | null }

/** What changed about what they pay for, once, whoever noticed it first. */
function countPlan(userId: string, before: PaidPlan | undefined, now: PaidPlan | null) {
  const say = (event: string, plan: Plan) => count(event, userId, null, { plan, from: before?.plan ?? "free" })
  if (!now) return before && say("plan ended", "free")
  if (!before) say("plan started", now.plan)
  else if (before.plan !== now.plan) say("plan changed", now.plan)
  if (now.endsAt && !before?.endsAt) say("plan cancelled", now.plan)
  if (!now.endsAt && before?.endsAt) say("plan resumed", now.plan)
}

/** Asks Polar about a renewal it should have told us about by now. */
async function catchUp(db: Db, userId: string) {
  if (!canPay()) return
  const late = and(eq(subscription.userId, userId), isNotNull(subscription.polarId), lt(subscription.renewsAt, new Date()))
  const [found] = await db.select({ userId: subscription.userId }).from(subscription).where(late)
  if (found) await syncPlan(db, userId).catch(() => {}) // Next time, then.
}

/** Where to count what one network does. Undefined when the address isn't known, as in development. */
export const networkCounter = (what: string, ip: string) => (ip ? { key: `${what}:${scrambled("network", network(ip))}`, period: today() } : undefined)

/** One home or phone gets a whole block of IPv6 addresses, so only its first half counts. */
function network(ip: string) {
  if (!ip.includes(":") || ip.includes(".")) return ip
  const [start, end] = ip.split("::")
  const [first, last] = [start, end].map((part) => (part ? part.split(":") : []))
  const groups = end === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last]
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":")
}

type Person = { id: string; email: string }

/** Where someone's questions are counted. A free try goes by address, so deleting the account doesn't bring it back. */
function skyCounter(who: Person, per: "once" | "day" | "month") {
  if (per === "once") return { key: `sky-try:${scrambled("inbox", inbox(who.email))}`, period: "once" }
  return { key: `sky:${who.id}`, period: per === "day" ? today() : today().slice(0, 7), userId: who.id }
}

async function rulesFor(db: Db | Tx, userId: string) {
  if (!plansOn()) return { plan: null, endsAt: null, renewsAt: null, paid: false, ...BEFORE }
  const has = await planOf(db, userId)
  return { ...has, ...PLANS[has.plan] }
}

/** Plus or Premium, also one we gave them. */
const pays = (plan: Plan | null) => plan === "plus" || plan === "premium"

/** What the app shows. It's worked out again for each request that needs it. */
export async function accessOf(db: Db, who: Person): Promise<Access> {
  await catchUp(db, who.id)
  const { plan, endsAt, renewsAt, paid, trips, people, maps, ratings, sky } = await rulesFor(db, who.id)
  const until = await graceUntil(db, who.id)
  return {
    plan,
    endsAt: endsAt?.toISOString() ?? null,
    renewsAt: renewsAt?.toISOString() ?? null,
    paid,
    trips,
    people,
    maps,
    ratings,
    sky: sky && { max: sky.max, per: sky.per, left: Math.max(0, sky.max - (await countOf(db, skyCounter(who, sky.per)))) },
    mustConfirm: !pays(plan) && (await mustConfirm(db, who.id)),
    graceUntil: until?.toISOString() ?? null,
  }
}

/**
 * Whether they hear about others' changes to this host's trip at once. On Premium they do, in any trip. A Premium host
 * also gives it to everyone in the trip, whatever their own plan.
 */
export async function hearsAtOnce(db: Db, userId: string, hostId: string) {
  if ((await rulesFor(db, userId)).live) return true
  return userId !== hostId && (await rulesFor(db, hostId)).live
}

/** How many of their own trips stay editable. During the grace after a paid plan, all of them. */
async function tripsKept(tx: Db | Tx, hostId: string) {
  const { trips } = await rulesFor(tx, hostId)
  if (trips >= LIMITS.itineraries) return trips
  if (await graceUntil(tx, hostId)) return LIMITS.itineraries
  return trips
}

const isShared = sql<boolean>`(exists (select 1 from ${member} where ${member.itineraryId} = ${itinerary.id}) or exists (select 1 from ${joinCode} where ${joinCode.itineraryId} = ${itinerary.id} and ${joinCode.endsAt} > now()))`

/**
 * Which of a host's trips can be changed, by the host and by its guests: as many as the host's plan keeps. The host's
 * choice comes first, then shared trips, then the oldest. Null: all of them. The others can only be read, exported and
 * deleted, so nobody loses what they saved before their plan ended.
 */
export async function changeable(tx: Db | Tx, hostId: string): Promise<Set<string> | null> {
  const trips = await tripsKept(tx, hostId)
  if (trips >= LIMITS.itineraries) return null
  const own = await tx
    .select({ id: itinerary.id, shared: isShared })
    .from(itinerary)
    .where(eq(itinerary.userId, hostId))
    .orderBy(asc(itinerary.createdAt), asc(itinerary.id))
  const chosen = await tx.select({ id: keptTrip.itineraryId }).from(keptTrip).where(eq(keptTrip.userId, hostId)).orderBy(asc(keptTrip.position), asc(keptTrip.itineraryId))
  const known = new Set(own.map((i) => i.id))
  const ranked = [
    ...chosen.map((c) => c.id).filter((id) => known.has(id)),
    ...own.filter((i) => i.shared).map((i) => i.id),
    ...own.map((i) => i.id),
  ]
  const kept: string[] = []
  for (const id of ranked) if (!kept.includes(id) && kept.length < trips) kept.push(id)
  return new Set(kept)
}

/** Moves the version of trips whose editability changed, so open clients load them again. Lock trips in id order. */
export async function bumpIfEditabilityMoved(tx: Tx, hostId: string, was: Set<string> | null) {
  const now = await changeable(tx, hostId)
  const trips = await tx.select({ id: itinerary.id }).from(itinerary).where(eq(itinerary.userId, hostId)).orderBy(asc(itinerary.id))
  for (const { id } of trips) {
    const before = !was || was.has(id)
    const after = !now || now.has(id)
    if (before === after) continue
    await tx.select({ id: itinerary.id }).from(itinerary).where(eq(itinerary.id, id)).for("update")
    await tx.update(itinerary).set({ updatedAt: sql`greatest(clock_timestamp(), ${itinerary.updatedAt} + interval '1 millisecond')` }).where(eq(itinerary.id, id))
  }
}

/** The host's stored choice, in the order they picked. */
export async function keptTripIds(tx: Db | Tx, userId: string) {
  const rows = await tx.select({ id: keptTrip.itineraryId }).from(keptTrip).where(eq(keptTrip.userId, userId)).orderBy(asc(keptTrip.position), asc(keptTrip.itineraryId))
  return rows.map((r) => r.id)
}

/**
 * Replaces which of their trips stay editable. Empty: back to the default. Ids must be their own, at most as many as
 * there can be. Always under the host's user lock.
 */
export async function saveKeptTrips(tx: Tx, userId: string, ids: string[]) {
  const unique = [...new Set(ids)]
  const allowed = await tripsKept(tx, userId)
  if (unique.length > allowed) throw new ApiFailure("bad_request", "That's more itineraries than can stay editable.")
  if (unique.length) {
    const found = await tx.select({ id: itinerary.id }).from(itinerary).where(and(eq(itinerary.userId, userId), inArray(itinerary.id, unique)))
    if (found.length !== unique.length) throw new ApiFailure("not_found", "There's no itinerary with this id.")
  }
  await tx.delete(keptTrip).where(eq(keptTrip.userId, userId))
  if (unique.length) await tx.insert(keptTrip).values(unique.map((itineraryId, position) => ({ userId, itineraryId, position })))
}

/** Refuses a change to a trip that the host's plan doesn't keep. Everything that changes a trip must ask this first. */
export async function needChangeable(tx: Tx, hostId: string, itineraryId: string, userId: string) {
  const kept = await changeable(tx, hostId)
  if (kept && !kept.has(itineraryId)) throw new ApiFailure("plan_required", userId === hostId ? NOT_THIS_ONE : HOST_NOT_THIS_ONE)
}

/** Refuses another trip of their own when their plan keeps no more. `used` is how many they have. */
export async function needRoomForTrip(tx: Tx, userId: string, used: number) {
  const { trips } = await rulesFor(tx, userId)
  if (used < trips) return
  throw new ApiFailure("limit_reached", trips < LIMITS.itineraries ? ONE_TRIP : `You can have up to ${LIMITS.itineraries} itineraries.`)
}

/** Only Plus and Premium invite people and make codes. Joining someone else's trip is for everyone. */
export async function needHosting(tx: Db | Tx, userId: string) {
  if ((await rulesFor(tx, userId)).people === 0) throw new ApiFailure("plan_required", NO_HOSTING)
}

/**
 * Refuses one more person in a host's trip than the host's plan has places for. `used` is everyone invited or in it,
 * without the host. Someone who was invited has a place already, but only gets in while the trip isn't over the limit,
 * as after its host went from Premium to Plus, or to Free.
 */
export async function needPlaceWith(tx: Tx, hostId: string, used: number, isInvited: boolean) {
  const { people } = await rulesFor(tx, hostId)
  if (people === 0) throw new ApiFailure("limit_reached", HOST_FULL)
  if (used + 1 + Number(!isInvited) > people) throw new ApiFailure("limit_reached", `Up to ${people} people can plan this itinerary together.`)
}

/** The most days Sky plans at once for them. */
export const tripDaysOf = async (db: Db, userId: string) => (await rulesFor(db, userId)).tripDays

/** Counts a question for Sky, or refuses it. Gives back how to undo that, for when Sky couldn't answer, and their plan. */
export async function spendQuestion(db: Db, who: Person, ip: string): Promise<{ giveBack: () => Promise<void>; plan: Plan | null }> {
  const { sky, plan } = await rulesFor(db, who.id)
  // Before anything is counted. An address is free to make up, and an answer isn't.
  if (!pays(plan) && (await mustConfirm(db, who.id))) throw new ApiFailure("unconfirmed", UNCONFIRMED)
  // First, and never given back, so asking again and again after a refusal or an error stops too.
  if (!(await countOne(db, { key: `sky-hour:${who.id}`, period: new Date().toISOString().slice(0, 13), userId: who.id }, PER_HOUR))) throw new ApiFailure("limit_reached", HOUR_USED)
  if (!(await countOne(db, { key: `sky-day:${who.id}`, period: today(), userId: who.id }, PER_DAY))) throw new ApiFailure("limit_reached", DAY_USED)
  if (!sky) return { giveBack: async () => {}, plan }
  const counter = skyCounter(who, sky.per)
  if (!(await countOne(db, counter, sky.max))) {
    if (sky.per === "once") throw new ApiFailure("plan_required", TRIED)
    throw new ApiFailure("limit_reached", sky.per === "month" ? MONTH_USED : DAY_USED)
  }
  const giveBack = async () => void (await uncountOne(db, counter))
  if (sky.per !== "month") {
    const perNetwork = sky.per === "once" ? TRIES_PER_NETWORK : PER_NETWORK_BEFORE
    const refused =
      ip && !(await countOne(db, { key: `sky-network:${scrambled("network", network(ip))}`, period: today() }, perNetwork))
        ? NETWORK_USED
        : !(await countOne(db, { key: "sky-unpaid", period: today() }, UNPAID_PER_DAY)) && UNPAID_USED
    if (refused) {
      await giveBack()
      throw new ApiFailure("limit_reached", refused)
    }
  }
  return { giveBack, plan }
}
