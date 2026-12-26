/** Whose map someone gets: Google's costs money for every place, so it goes by their plan. */
import { afterEach, beforeEach, expect, test, vi } from "vitest"

// Named here, so the checks for the server's code don't follow it into the browser's.
const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)
type Maps = { maps: "google" | "open"; ratings: boolean }
type Google = {
  mapsFor(access: Maps, key?: boolean): { map: boolean; ratings: boolean; sky: boolean }
  chooseMaps(access: Maps): void
  usesGoogle(): boolean
  showsRatings(): boolean
  findsOnGoogle(): boolean
}
const FREE: Maps = { maps: "open", ratings: false }
const PAID: Maps = { maps: "google", ratings: true }

/** The site as it's built, with a key or without. */
async function site(key: string) {
  vi.resetModules()
  vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", key)
  return (await load("google")) as Google
}
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => ({ ...node, remove: () => {} }), createTextNode: () => node, addEventListener: () => {} })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test("Free gets OpenStreetMap, and Sky finds its places there too", async () => {
  const { mapsFor } = await site("")
  expect(mapsFor(FREE, true)).toEqual({ map: false, ratings: false, sky: false })
  expect(mapsFor(PAID, true)).toEqual({ map: true, ratings: true, sky: true })
  // Ratings come with Google's map, never alone.
  expect(mapsFor({ maps: "open", ratings: true }, true)).toEqual({ map: false, ratings: false, sky: false })
  // An answer from before the server said: nothing that costs.
  expect(mapsFor({} as Maps, true)).toEqual({ map: false, ratings: false, sky: false })
})

test("without a key everyone gets OpenStreetMap, whatever they pay for", async () => {
  const google = await site("")
  google.chooseMaps(PAID)
  expect([google.usesGoogle(), google.showsRatings(), google.findsOnGoogle()]).toEqual([false, false, false])
})

test("nothing of Google's until the account says what its plan has, and then by the plan", async () => {
  const google = await site("a-key")
  expect([google.usesGoogle(), google.showsRatings()]).toEqual([false, false])
  google.chooseMaps(PAID)
  expect([google.usesGoogle(), google.showsRatings(), google.findsOnGoogle()]).toEqual([true, true, true])
  google.chooseMaps(FREE)
  expect([google.usesGoogle(), google.showsRatings(), google.findsOnGoogle()]).toEqual([false, false, false])
})

test("on Free, a card that asks for a photo or a rating doesn't load Google's script", async () => {
  const google = await site("a-key")
  google.chooseMaps(FREE)
  const { placesLibrary } = (await load("google-photos")) as { placesLibrary(signal: AbortSignal): Promise<unknown> }
  await expect(placesLibrary(AbortSignal.timeout(10_000))).rejects.toThrow("Google Maps didn't load")
})

test("Google's details, photos and ratings are asked for only on a plan that shows them", async () => {
  const google = await site("a-key")
  google.chooseMaps(FREE)
  const { detailFields } = (await load("google-find")) as { detailFields(): string[] }
  expect(detailFields()).toEqual(["displayName", "formattedAddress", "location"])
  google.chooseMaps(PAID)
  expect(detailFields()).toEqual(["displayName", "formattedAddress", "location", "photos", "rating", "userRatingCount"])
})
