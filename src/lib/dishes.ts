import { useEffect, useState } from "react"
import { DISH_PHOTOS, type DishPhoto } from "./dish-photos"
import { showsRatings } from "./google"
import { findGoogleReviews } from "./google-photos"
import { lookUpFacts } from "./meal-guess"
import type { Place } from "./types"
import { t, type Message } from "./i18n"

/**
 * Works out what to order at a restaurant. Your own notes win, then the dish its Google reviews mention most
 * (with a Google key), then what its name or its OpenStreetMap cuisine says it serves.
 * The photos show an example of the dish, not this restaurant's version, and must be labelled that way.
 */
export type SignatureDish = {
  name: string
  /** Absent when there's no good free photo of the dish. */
  photo?: DishPhoto
  /** Where the suggestion came from, e.g. "3 of 5 Google reviews mention it". */
  reason: () => string
}

/** Specific dishes come before general ones: on a tie the first wins. Photos are looked up by name in DISH_PHOTOS. */
const DISHES: [name: Message, match: RegExp][] = [
  ["Tonkotsu ramen", /\btonkotsu\b|豚骨|とんこつ/i],
  ["Tsukemen", /\btsukemen\b|つけ麺|つけめん/i],
  ["Hiyashi chuka", /\bhiyashi chuu?ka\b|冷やし中華/i],
  ["Katsu curry", /\bkatsu ?curry\b|カツカレー/i],
  ["Katsudon", /\bkatsu ?don\b|カツ丼|かつ丼/i],
  ["Tonkatsu", /\b(tonkatsu|pork cutlets?)\b|とんかつ|豚カツ|トンカツ/i],
  ["Kushikatsu", /\bkushi ?(katsu|age)\b|串カツ|串かつ|串揚/i],
  ["Kaisendon", /\b(kaisen ?-?don|seafood bowls?|chirashi)\b|海鮮丼|ちらし/i],
  ["Unadon", /\b(unagi|unadon|unaju|hitsumabushi|eel)\b|うなぎ|鰻|ひつまぶし/i],
  ["Oyakodon", /\boyako ?don\b|親子丼/i],
  ["Gyudon", /\b(gyu ?-?don|beef bowls?)\b|牛丼/i],
  ["Yakisoba", /\byakisoba\b|焼きそば|焼そば/i],
  ["Monjayaki", /\bmonja(yaki)?\b|もんじゃ/i],
  ["Okonomiyaki", /\bokonomiyaki\b|お好み焼/i],
  ["Takoyaki", /\b(takoyaki|octopus balls?)\b|たこ焼|タコ焼/i],
  ["Motsunabe", /\bmotsu ?nabe\b|もつ鍋/i],
  ["Sukiyaki", /\bsukiyaki\b|すき焼/i],
  ["Shabu-shabu", /\bshabu([ -]?shabu)?\b|しゃぶ/i],
  ["Teppanyaki", /\bteppan(yaki)?\b|鉄板焼/i],
  ["Yakitori", /\byakitori\b|焼き鳥|焼鳥|やきとり/i],
  ["Yakiniku", /\byakiniku\b|焼肉|焼き肉/i],
  ["Wagyu", /\b(wagyu|(kobe|matsusaka|hida|omi) beef)\b|和牛|神戸牛|神戸ビーフ|松阪牛|飛騨牛|近江牛/i],
  ["Omurice", /\b(omurice|omu ?rice)\b|オムライス/i],
  ["Hamburg steak", /\b(hambagu|hamburg(er)? steaks?)\b|ハンバーグ/i],
  ["Karaage", /\bkaraage\b|唐揚|からあげ|から揚げ/i],
  ["Oden", /\boden\b|おでん/i],
  ["Kaiseki", /\bkaiseki\b|懐石|会席/i],
  ["Onigiri", /\b(onigiri|omusubi|rice balls?)\b|おにぎり|おむすび/i],
  ["Tamagoyaki", /\btamago ?yaki\b|玉子焼|卵焼/i],
  ["Taiyaki", /\btaiyaki\b|たい焼|鯛焼/i],
  ["Kakigori", /\b(kakig[oō]u?ri|shaved ice)\b|かき氷/i],
  ["Melonpan", /\bmelon ?-?pan\b|メロンパン/i],
  ["Dango", /\bdango\b|団子|だんご/i],
  ["Mochi", /\b(mochi|daifuku)\b|大福|餅/i],
  ["Gyoza", /\b(gyozas?|dumplings?)\b|餃子|ギョーザ/i],
  ["Oysters", /\boysters?\b|牡蠣|牡蛎|カキ小屋/i],
  ["Crab", /\b(crabs?|kani)\b|蟹|かに道楽|カニ/i],
  ["Tempura", /\b(tempura|tendon)\b|天ぷら|天麩羅|天丼/i],
  ["Udon", /\budon\b|うどん/i],
  ["Soba", /\bsoba\b|蕎麦|(?<!焼き?|中華)そば/i],
  ["Ramen", /\bramen\b|ラーメン|らーめん|拉麺|中華そば/i],
  ["Sashimi", /\bsashimi\b|刺身/i],
  ["Sushi", /\b(sushi|omakase|nigiri)\b|寿司|鮨|すし/i],
  ["Curry", /\bcurry\b|カレー/i],
  ["Pancakes", /\b(pancakes?|hot ?cakes?)\b|パンケーキ|ホットケーキ/i],
  ["Parfait", /\bparfaits?\b|パフェ/i],
  ["Ice cream", /\b(ice ?cream|gelato|soft ?serve)\b|アイスクリーム|ジェラート|ソフトクリーム/i],
  ["Croissants", /\b(croissants?|bakery|boulangerie)\b|クロワッサン|ベーカリー|パン屋/i],
  ["Matcha", /\bmatcha\b|抹茶/i],
  ["Burgers", /\b(ham)?burgers?\b(?! steak)|ハンバーガー/i],
  ["Pizza", /\b(pizzas?|pizzeria)\b|ピザ|ピッツァ/i],
  ["Tacos", /\b(tacos?|taqueria)\b|タコス/i],
  ["Pasta", /\b(pasta|spaghetti)\b|パスタ|スパゲ/i],
  ["Sandwiches", /\b(sandwich(es)?|sando)\b|サンドイッチ|サンド/i],
  ["Steak", /\bsteak(house|s)?\b|ステーキ/i],
  ["Coffee", /\b(coffee|caf[eé]|espresso|kissaten)\b|珈琲|コーヒー|喫茶/i],
]

const clean = (s: string) => s.replace(/[_;]/g, " ")

/** The first dish written in the text; if several are, the most specific one. */
export const dishIn = (text: string): string | null => DISHES.find(([, match]) => match.test(clean(text)))?.[0] ?? null

/** The dish that the most reviews mention, counted once per review. */
export function dishInReviews(reviews: string[]): { name: string; count: number } | null {
  let best: { name: string; count: number } | null = null
  for (const [name, match] of DISHES) {
    const count = reviews.filter((r) => match.test(r)).length
    if (count > (best?.count ?? 0)) best = { name, count }
  }
  return best
}

async function findDish(place: Place, signal: AbortSignal): Promise<SignatureDish | null> {
  const dish = (name: string, reason: () => string) => ({ name, photo: DISH_PHOTOS[name] as DishPhoto | undefined, reason })
  const noted = place.notes && dishIn(place.notes)
  if (noted) return dish(noted, () => t("from your notes"))

  if (showsRatings()) {
    const reviews = await findGoogleReviews(place, signal).catch(() => {
      signal.throwIfAborted()
      return []
    })
    const top = dishInReviews(reviews)
    // One mention could be a passing remark; the name and cuisine say more than that.
    if (top && top.count >= 2) return dish(top.name, () => t("{n} of {total} Google reviews mention it", { n: top.count, total: reviews.length }))
  }

  const named = dishIn(place.name)
  if (named) return dish(named, () => t("from the restaurant's name"))
  const listed = dishIn((await lookUpFacts(place, signal)).text)
  return listed ? dish(listed, () => t("from its OpenStreetMap listing")) : null
}

/** Kept in memory only: Google's reviews can't be stored. */
const found = new Map<string, SignatureDish | null>()

/** The dish to order at a restaurant. `undefined` while looking, `null` when nothing says. */
export function useSignatureDish(place: Place, enabled: boolean): SignatureDish | null | undefined {
  const key = JSON.stringify([place.name, place.lat, place.lng, place.googlePlaceId, place.notes])
  const [, refresh] = useState(0)

  useEffect(() => {
    if (!enabled || found.has(key)) return
    const ctrl = new AbortController()
    findDish(place, ctrl.signal)
      .catch(() => null)
      .then((dish) => {
        if (ctrl.signal.aborted) return
        found.set(key, dish)
        refresh((n) => n + 1)
      })
    return () => ctrl.abort()
    // The `place` fields that matter are all in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])

  return enabled ? found.get(key) : null
}
