import { and, eq, sql } from "drizzle-orm"
import type { Plan } from "../shared/api.js"
import type { Db } from "./db/client.js"
import { skyCost } from "./db/schema.js"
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
} as const

const NANOS = 1_000_000_000
const FROM_2027 = Date.UTC(2027, 0, 1)

const from2027 = (now: Date) => now.getTime() >= FROM_2027

/** Dollars to nanodollars, so adding never drifts. */
export const nanosOf = (dollars: number) => Math.round(dollars * NANOS)

export const monthOf = (now = new Date()) => today(now).slice(0, 7)

/** When this calendar month's fair use starts again, as an ISO day. */
export function resetsOn(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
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

export async function costNanos(db: Db, userId: string, now = new Date()) {
  const [found] = await db
    .select({ nanos: skyCost.nanos })
    .from(skyCost)
    .where(and(eq(skyCost.userId, userId), eq(skyCost.period, monthOf(now))))
  return found?.nanos ?? 0
}

/**
 * Adds this answer's estimated cost. Locks the user first, then upserts the month's row, so two answers at once both
 * count and nothing is lost.
 */
export async function addCost(db: Db, userId: string, nanos: number, now = new Date()) {
  if (nanos <= 0) return
  const period = monthOf(now)
  await db.transaction(async (tx) => {
    await lockUser(tx, userId)
    await tx
      .insert(skyCost)
      .values({ userId, period, nanos })
      .onConflictDoUpdate({
        target: [skyCost.userId, skyCost.period],
        set: { nanos: sql`${skyCost.nanos} + ${nanos}`, updatedAt: now },
      })
  })
}

export async function fairUseOf(db: Db, userId: string, plan: Plan | null, now = new Date()) {
  if (plan !== "plus" && plan !== "premium") return null
  const cap = capOf(plan, now)!
  const warn = warnOf(plan)!
  const used = (await costNanos(db, userId, now)) / NANOS
  return { warn: used >= warn, capped: used >= cap, resets: resetsOn(now) }
}

/** Whether a new question must wait. A leg of an answer already under way is never refused: that would cut it off. */
export async function overCap(db: Db, userId: string, plan: Plan | null, now = new Date()) {
  const cap = plan ? capOf(plan, now) : null
  if (cap === null) return false
  return (await costNanos(db, userId, now)) / NANOS >= cap
}

const CAP_SAID = {
  en: (date: string) =>
    `You've reached this month's fair-use limit for Sky. It starts again on ${date}. You can keep planning on the map until then.`,
  zh: (date: string) => `你已達到本月 Sky 的合理使用上限。${date} 會重新計算。在那之前，你仍可以在地圖上規劃行程。`,
  es: (date: string) => `Llegaste al límite de uso razonable de Sky de este mes. Se reinicia el ${date}. Mientras tanto, puedes seguir planificando en el mapa.`,
}

/** Sky's own words when the cap is reached, in the language of the question. */
export function capAnswer(language: "en" | "zh" | "es", now = new Date()) {
  const iso = resetsOn(now)
  const date =
    language === "zh"
      ? `${iso.slice(0, 4)}年${Number(iso.slice(5, 7))}月${Number(iso.slice(8, 10))}日`
      : language === "es"
        ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("es", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
        : new Date(`${iso}T00:00:00Z`).toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
  return CAP_SAID[language](date)
}
