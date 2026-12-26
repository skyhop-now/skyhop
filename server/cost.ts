import { and, eq, gte, isNull, sql } from "drizzle-orm"
import type { Plan } from "../shared/api.js"
import type { Db } from "./db/client.js"
import { skyCost } from "./db/schema.js"
import { count } from "./metrics.js"
import { lockUser } from "./session.js"
import { today } from "./usage.js"

/**
 * List prices for what Sky costs us. Gemini's rise on 1 January 2027. Google's are the first paid band, after the free
 * ones of the month: Text Search that only asks for ids is free, Place Details is Pro without ratings and Enterprise with
 * them, and a photo is its own call. Change these when the prices do.
 */
export const PRICES = {
  geminiReadPerMillion: { until2027: 0.75, from2027: 1.5 },
  geminiWritePerMillion: { until2027: 3.75, from2027: 7.5 },
  textSearchIdsPerThousand: 0,
  placeDetailsProPerThousand: 17,
  placeDetailsEnterprisePerThousand: 20,
  placePhotoPerThousand: 7,
} as const

/** About 5× a typical Premium month. Plus gets 3×, which is three fifths of Premium's cap. */
export const FAIR_USE = {
  warnPremium: 14.5,
  capPremiumUntil2027: 25.75,
  capPremiumFrom2027: 28.95,
  plusOfPremium: 3 / 5,
  /** Internal only: first time this window's cost crosses this, one server signal is sent. */
  alertPlus: 5.75,
  alertPremium: 9.5,
} as const

const NANOS = 1_000_000_000
const FROM_2027 = Date.UTC(2027, 0, 1)

const from2027 = (now: Date) => now.getTime() >= FROM_2027

/** Dollars to nanodollars, so adding never drifts. */
export const nanosOf = (dollars: number) => Math.round(dollars * NANOS)

export const monthOf = (now = new Date()) => today(now).slice(0, 7)

/** An allowance window: cost is counted under `key` from `start` until `end`, not including `end`. */
export type CostWindow = { key: string; start: Date; end: Date }

/** Subscriptions: the UTC calendar month, the same period Plus counts its questions in. */
export function monthWindow(now = new Date()): CostWindow {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { key: monthOf(now), start, end }
}

/**
 * A Trip Pass window. `orderId` is Polar's order id. Cost is counted from `start` until `end`.
 * The PR that adds the pass calls this from `windowFor` for someone whose Plus comes only from the pass.
 */
export function passWindow(orderId: string, start: Date, end: Date): CostWindow {
  return { key: `pass:${orderId}`, start, end }
}

/**
 * Which bucket this person's fair use is counted in. Subscriptions stay on the UTC month.
 * When the Trip Pass lands, change only this: if Plus comes from an unexpired pass and not from a subscription,
 * look up the pass order whose [start, end) contains `now` and return `passWindow(...)`.
 */
export async function windowFor(_db: Db, _userId: string, now = new Date()): Promise<CostWindow> {
  return monthWindow(now)
}

/** When this window starts again, as the UTC instant of `end`. The browser formats it in the person's own time zone. */
export function resetsAt(window: CostWindow) {
  return window.end.toISOString()
}

export function geminiPrices(now = new Date()) {
  const later = from2027(now)
  return {
    read: later ? PRICES.geminiReadPerMillion.from2027 : PRICES.geminiReadPerMillion.until2027,
    write: later ? PRICES.geminiWritePerMillion.from2027 : PRICES.geminiWritePerMillion.until2027,
  }
}

export function capOf(plan: Plan, now = new Date()) {
  const premium = from2027(now) ? FAIR_USE.capPremiumFrom2027 : FAIR_USE.capPremiumUntil2027
  if (plan === "premium") return premium
  if (plan === "plus") return premium * FAIR_USE.plusOfPremium
  return null
}

export function warnOf(plan: Plan) {
  if (plan === "premium") return FAIR_USE.warnPremium
  if (plan === "plus") return FAIR_USE.warnPremium * FAIR_USE.plusOfPremium
  return null
}

export function alertOf(plan: Plan | null) {
  if (plan === "premium") return FAIR_USE.alertPremium
  if (plan === "plus") return FAIR_USE.alertPlus
  return null
}

/** Gemini tokens at the prices of `now`. Thinking is already in `wrote`. */
export function geminiNanos(read: number, wrote: number, now = new Date()) {
  const { read: readPrice, write: writePrice } = geminiPrices(now)
  // $ per million tokens × tokens / 1e6 × 1e9 nanodollars = price × tokens × 1000.
  return Math.round(read * readPrice * 1000 + wrote * writePrice * 1000)
}

/**
 * What the browser will spend on Google to find these places of Sky's answer. One Text Search (ids only), one Place
 * Details, and a photo when the plan shows them. Extra lookups when the first name differs aren't counted: this is the
 * typical cost, not the worst one.
 */
export function mapsNanos(places: number, ratings: boolean) {
  if (places <= 0) return 0
  const details = ratings ? PRICES.placeDetailsEnterprisePerThousand : PRICES.placeDetailsProPerThousand
  const photo = ratings ? PRICES.placePhotoPerThousand : 0
  const perThousand = PRICES.textSearchIdsPerThousand + details + photo
  // $ per thousand × places / 1000 × 1e9 nanodollars = price × places × 1e6.
  return Math.round(places * perThousand * 1_000_000)
}

export async function costNanos(db: Db, userId: string, now = new Date(), window?: CostWindow) {
  const key = (window ?? (await windowFor(db, userId, now))).key
  const [found] = await db
    .select({ nanos: skyCost.nanos })
    .from(skyCost)
    .where(and(eq(skyCost.userId, userId), eq(skyCost.period, key)))
  return found?.nanos ?? 0
}

type CostWrite = {
  now?: Date
  plan?: Plan | null
  window?: CostWindow
  headers?: Headers | null
}

/**
 * Adds this answer's estimated cost. Locks the user first, then upserts the window's row, so two answers at once both
 * count. If this increment first crosses the internal margin, the same transaction sets `margin_alerted_at`, and one
 * PostHog event is sent after it commits.
 */
export async function addCost(db: Db, userId: string, nanos: number, write: CostWrite | Date = {}) {
  if (nanos <= 0) return
  const opts = write instanceof Date ? { now: write } : write
  const now = opts.now ?? new Date()
  const window = opts.window ?? (await windowFor(db, userId, now))
  const plan = opts.plan ?? null
  const alert = alertOf(plan)
  let newly = false
  await db.transaction(async (tx) => {
    await lockUser(tx, userId)
    await tx
      .insert(skyCost)
      .values({ userId, period: window.key, nanos })
      .onConflictDoUpdate({
        target: [skyCost.userId, skyCost.period],
        set: { nanos: sql`${skyCost.nanos} + ${nanos}`, updatedAt: now },
      })
    if (alert === null) return
    const marked = await tx
      .update(skyCost)
      .set({ marginAlertedAt: now })
      .where(and(eq(skyCost.userId, userId), eq(skyCost.period, window.key), isNull(skyCost.marginAlertedAt), gte(skyCost.nanos, nanosOf(alert))))
      .returning({ userId: skyCost.userId })
    newly = marked.length > 0
  })
  // After the commit, so a rolled-back increment never alerts, and a retry finds the marker already set.
  if (newly) count("fair use margin", userId, opts.headers ?? null, { plan, period: window.key })
}

export async function fairUseOf(db: Db, userId: string, plan: Plan | null, now = new Date(), window?: CostWindow) {
  if (plan !== "plus" && plan !== "premium") return null
  const bucket = window ?? (await windowFor(db, userId, now))
  const cap = capOf(plan, now)!
  const warn = warnOf(plan)!
  const used = (await costNanos(db, userId, now, bucket)) / NANOS
  return { warn: used >= warn, capped: used >= cap, resets: resetsAt(bucket) }
}

/** Whether a new question must wait. A leg of an answer already under way is never refused: that would cut it off. */
export async function overCap(db: Db, userId: string, plan: Plan | null, now = new Date(), window?: CostWindow) {
  const cap = plan ? capOf(plan, now) : null
  if (cap === null) return false
  const bucket = window ?? (await windowFor(db, userId, now))
  return (await costNanos(db, userId, now, bucket)) / NANOS >= cap
}

const CAP_SAID = {
  en: (when: string) =>
    `You've reached this month's fair-use limit for Sky. It starts again on ${when}. You can keep planning on the map until then.`,
  zh: (when: string) => `你已達到本月 Sky 的合理使用上限。${when} 會重新計算。在那之前，你仍可以在地圖上規劃行程。`,
  es: (when: string) => `Llegaste al límite de uso razonable de Sky de este mes. Se reinicia el ${when}. Mientras tanto, puedes seguir planificando en el mapa.`,
}

/**
 * Sky's own words when the cap is reached. The reset is the UTC instant; the browser replaces it with the person's
 * own time zone and locale, so nobody is shown a bare UTC date.
 */
export function capAnswer(language: "en" | "zh" | "es", now = new Date(), window = monthWindow(now)) {
  return CAP_SAID[language](resetsAt(window))
}
