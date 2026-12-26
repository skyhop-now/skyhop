import type { Place } from "./types"
import { msg, t, type Message } from "./i18n"

/** Works out which meal an untagged food place suits, from its name, notes, cuisine, opening hours and country. */
export type MealTime = "breakfast" | "lunch" | "dinner"
export type PlannedMeal = { meal: MealTime | "night"; /** Why, when it wasn't the user's own choice. */ reason?: string }
/** Only what can't be anything else: a brunch club isn't one, and a bar may well be for dinner. */
const NIGHT = /\b(night ?clubs?|disco(th[eè]que)?|cocktail (bar|lounge)|speakeasy|karaoke|(jazz|dance) club)\b|夜店|酒吧|ナイトクラブ|カラオケ/i

/** Whether it's for after dinner: as they or Sky marked it, or else by its name. */
export const isNight = (place: Place) => (place.meal && place.meal !== "unsure" ? place.meal === "night" : NIGHT.test(place.name))

type Facts = { text: string; hours: string }
type Scores = Record<MealTime, number>

type Clue = { match: RegExp; score: Partial<Scores>; reason: Message; where?: "japan" | "elsewhere" }

/** Checked in order; every match counts, and the strongest one for the chosen meal is given as the reason. */
const CLUES: Clue[] = [
  { match: /\b(breakfast|brunch|morning)\b|朝食|朝ごはん|朝ご飯|朝粥|モーニング/i, score: { breakfast: 8 }, reason: "it mentions breakfast" },
  { match: /\blunch\b|ランチ|昼食/i, score: { lunch: 8 }, reason: "it mentions lunch" },
  { match: /\bdinner\b|\bsupper\b|ディナー|夕食/i, score: { dinner: 8 }, reason: "it mentions dinner" },
  // A sushi or seafood-bowl place that serves salmon is still a lunch place.
  { match: /\b(sushi|sashimi|kaisen|donburi|chirashi|poke)\b|寿司|鮨|海鮮|丼/i, score: { lunch: 4, dinner: 2, breakfast: -2 }, reason: "sushi and rice bowls suit lunch" },
  { match: /\b(salmon|sake shioyaki|shiozake|grilled fish|yakizakana)\b|鮭|サーモン|焼き魚|焼魚/i, score: { breakfast: 4, lunch: 2 }, reason: "salmon and grilled fish are a classic Japanese breakfast", where: "japan" },
  { match: /\b(salmon|grilled fish)\b/i, score: { lunch: 2, dinner: 3 }, reason: "fish mains suit dinner here", where: "elsewhere" },
  { match: /\b(onigiri|okayu|ochazuke|miso soup|tamago ?sando|teishoku|gohan)\b|おにぎり|おむすび|お粥|茶漬け|味噌汁|定食/i, score: { breakfast: 3, lunch: 2 }, reason: "rice-and-soup sets are a typical Japanese breakfast", where: "japan" },
  { match: /\b(caf[eé]|coffee|coffee_shop|bakery|boulangerie|pancakes?|bagels?|toast|croissants?|kissaten|egg|eggs)\b|喫茶|珈琲|コーヒー|パン屋|ベーカリー/i, score: { breakfast: 4, lunch: 1 }, reason: "cafés and bakeries suit the morning" },
  { match: /\b(ramen|udon|soba|noodles?|tonkatsu|katsu|curry|gyudon|tempura|okonomiyaki|takoyaki|gyoza|burgers?|sandwich(es)?|pizza|tacos?|deli|market)\b|ラーメン|うどん|そば|蕎麦|とんかつ|カレー|天ぷら|お好み焼|たこ焼|餃子|市場/i, score: { lunch: 4, dinner: 2 }, reason: "it's a quick, filling lunch" },
  { match: /\b(matcha|tea ?house|dessert|gelato|ice[_ ]cream|mochi|sweets|parfait|wagashi)\b|抹茶|甘味|茶屋|和菓子|かき氷/i, score: { lunch: 3 }, reason: "sweets and tea fit the middle of the day" },
  { match: /\b(wagyu|yakiniku|steak(house)?|kaiseki|sukiyaki|shabu|yakitori|kushi(katsu|age)|teppanyaki|omakase|hot ?pot|bbq|barbecue|grill|beef)\b|和牛|焼肉|焼き鳥|焼鳥|懐石|すき焼|しゃぶ|鉄板|ステーキ/i, score: { dinner: 5, lunch: 1 }, reason: "it's the kind of meal people have in the evening" },
  { match: /\b(izakaya|bar|pub|wine|cocktails?|brewery|beer|biergarten|sake bar)\b|居酒屋|酒場|バー/i, score: { dinner: 7, breakfast: -4 }, reason: "bars and izakaya open in the evening" },
]

const inJapan = (p: Place) =>
  /japan|日本/i.test(p.address) || (p.lat > 30 && p.lat < 45.6 && p.lng > 129.6 && p.lng < 146)

const SUITS: Record<MealTime, Message> = {
  breakfast: msg("it suits breakfast best alongside your other meals"),
  lunch: msg("it suits lunch best alongside your other meals"),
  dinner: msg("it suits dinner best alongside your other meals"),
}
const FILLS: Record<MealTime, Message> = {
  breakfast: msg("no clear clues, so it fills the breakfast slot"),
  lunch: msg("no clear clues, so it fills the lunch slot"),
  dinner: msg("no clear clues, so it fills the dinner slot"),
}

/** Opening hours are the strongest clue, mostly for ruling meals out. */
function scoreHours(hours: string): { score: Scores; reason: string } | null {
  const ranges = [...hours.matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)].map((m) => {
    const open = Number(m[1]) + Number(m[2]) / 60
    const close = Number(m[3]) + Number(m[4]) / 60
    return { open, close: close <= open ? close + 24 : close }
  })
  if (ranges.length === 0) return null
  const openAt = (from: number, to: number) => ranges.some((r) => r.open <= to && r.close >= from)
  const score: Scores = {
    breakfast: openAt(8, 9.5) ? 3 : -20,
    lunch: openAt(12, 13) ? 1 : -20,
    dinner: openAt(18.5, 19.5) ? 1 : -20,
  }
  return { score, reason: t("it's open {hours}", { hours: hours.length > 40 ? `${hours.slice(0, 40)}…` : hours }) }
}

export function guessMeal(place: Place, facts: Facts, taken: MealTime[] = []): { meal: MealTime; reason: string; confidence: number } {
  const text = [place.name, place.notes, facts.text].filter(Boolean).join(" ").replace(/[_;]/g, " ")
  const country = inJapan(place) ? "japan" : "elsewhere"
  const total: Scores = { breakfast: 0, lunch: 0, dinner: 0 }
  const reasons: { score: Partial<Scores>; reason: string }[] = []
  for (const clue of CLUES) {
    if ((clue.where && clue.where !== country) || !clue.match.test(text)) continue
    reasons.push(clue)
  }
  const hours = scoreHours(facts.hours)
  if (hours) reasons.push(hours)
  const meals = Object.keys(total) as MealTime[]
  for (const r of reasons) for (const m of meals) total[m] += r.score[m] ?? 0

  const known = reasons.length > 0
  // Spread places over the day when the clues don't clearly say otherwise.
  for (const m of taken) total[m] -= 1.5
  // Slight default order for a tie: lunch, then dinner, then breakfast.
  const ranked = (["lunch", "dinner", "breakfast"] as MealTime[]).sort((a, b) => total[b] - total[a])
  const meal = ranked[0]
  // Only give a reason that points at this meal; when another was ruled out, that's down to the hours.
  const why =
    reasons
      .filter((r) => (r.score[meal] ?? 0) > 0 && meals.every((m) => (r.score[m] ?? 0) <= r.score[meal]!) && r !== hours)
      .sort((a, b) => b.score[meal]! - a.score[meal]!)[0] ?? hours
  return {
    meal,
    reason: known && why ? why.reason : known ? SUITS[meal] : FILLS[meal],
    confidence: total[meal] - total[ranked[1]],
  }
}

const factsCache = new Map<string, Facts>()
let lastLookup = 0

const plain = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "")

/** Cuisine and opening hours from OpenStreetMap, only when an entry at the pin has the same name. */
export async function lookUpFacts(place: Place, signal: AbortSignal): Promise<Facts> {
  const key = `${place.name}@${place.lat},${place.lng}`
  const hit = factsCache.get(key)
  if (hit) return hit
  // Nominatim allows one request a second. Each caller books the next free slot, as several cards can ask at once.
  const slot = Math.max(Date.now(), lastLookup + 1100)
  lastLookup = slot
  await new Promise((r) => setTimeout(r, slot - Date.now()))
  signal.throwIfAborted()
  const d = 0.004
  const params = new URLSearchParams({
    format: "jsonv2",
    extratags: "1",
    namedetails: "1",
    limit: "3",
    q: place.name,
    bounded: "1",
    viewbox: [place.lng - d, place.lat + d, place.lng + d, place.lat - d].join(","),
  })
  const res = await fetch(`/api/nominatim/search?${params}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (!res.ok) throw new Error(`Lookup failed (${res.status})`)
  const results = (await res.json()) as {
    name?: string
    type?: string
    extratags?: Record<string, string> | null
    namedetails?: Record<string, string> | null
  }[]
  const wanted = plain(place.name)
  const match = results.find((r) =>
    [r.name ?? "", ...Object.values(r.namedetails ?? {})].some((n) => {
      const other = plain(n)
      return other.length > 2 && (wanted.includes(other) || other.includes(wanted))
    }),
  )
  const facts: Facts = {
    text: [match?.type, match?.extratags?.cuisine, ...Object.values(match?.namedetails ?? {})].filter(Boolean).join(" "),
    hours: match?.extratags?.opening_hours ?? "",
  }
  factsCache.set(key, facts)
  return facts
}

/** The meal for each food place: the user's tag where there is one, otherwise a reasoned guess. */
export async function planMeals(foodPlaces: Place[], signal: AbortSignal): Promise<Map<string, PlannedMeal>> {
  const meals = new Map<string, PlannedMeal>()
  const untagged: { place: Place; facts: Facts }[] = []
  for (const place of foodPlaces) {
    if (place.meal && place.meal !== "unsure") {
      meals.set(place.id, { meal: place.meal })
      continue
    }
    if (isNight(place)) {
      meals.set(place.id, { meal: "night", reason: msg("it's a place for the night") })
      continue
    }
    const facts = await lookUpFacts(place, signal).catch(() => {
      signal.throwIfAborted()
      return { text: "", hours: "" } // the name and notes still help
    })
    untagged.push({ place, facts })
  }
  // Settle the clearest ones first, so vague ones fill the meals left over.
  untagged.sort((a, b) => guessMeal(b.place, b.facts).confidence - guessMeal(a.place, a.facts).confidence)
  for (const { place, facts } of untagged) {
    if (NIGHT.test(facts.text.replace(/_/g, " "))) {
      meals.set(place.id, { meal: "night", reason: msg("it's a place for the night") })
      continue
    }
    const { meal, reason } = guessMeal(place, facts, [...meals.values()].flatMap((m) => (m.meal === "night" ? [] : m.meal)))
    meals.set(place.id, { meal, reason })
  }
  return meals
}
