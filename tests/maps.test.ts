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
  loadedGoogle(): boolean
  loadGoogle(language: string): Promise<void>
}
const FREE: Maps = { maps: "open", ratings: false }
const PAID: Maps = { maps: "google", ratings: true }

let scripts: { src: string; onerror?: () => void; remove(): void }[]
/** The site as it's built, with a key or without. */
async function site(key: string) {
  vi.resetModules()
  vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", key)
  return (await load("google")) as Google
}
beforeEach(() => {
  scripts = []
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("document", { documentElement: {}, head: { ...node, append: (script: (typeof scripts)[number]) => scripts.push(script) }, createElement: () => ({ ...node, remove: () => {} }), createTextNode: () => node, addEventListener: () => {} })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test("Free gets OpenStreetMap, and Sky's places are still found on Google", async () => {
  const { mapsFor } = await site("")
  expect(mapsFor(FREE, true)).toEqual({ map: false, ratings: false, sky: true })
  expect(mapsFor(PAID, true)).toEqual({ map: true, ratings: true, sky: true })
  // Ratings come with Google's map, never alone.
  expect(mapsFor({ maps: "open", ratings: true }, true)).toEqual({ map: false, ratings: false, sky: true })
  // An answer from before the server said: nothing that costs.
  expect(mapsFor({} as Maps, true)).toEqual({ map: false, ratings: false, sky: true })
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
  expect([google.usesGoogle(), google.showsRatings(), google.findsOnGoogle()]).toEqual([false, false, true])
  google.chooseMaps(PAID)
  expect([google.usesGoogle(), google.showsRatings()]).toEqual([true, true])
})

test("on Free, Google's script only loads when Sky looks for a place, and once", async () => {
  const google = await site("a-key")
  google.chooseMaps(FREE)
  const { placesLibrary } = (await load("google-photos")) as { placesLibrary(signal: AbortSignal): Promise<unknown> }
  // A card that asks for a photo or a rating doesn't load it, and doesn't wait ten seconds for it either.
  await expect(placesLibrary(AbortSignal.timeout(10_000))).rejects.toThrow("Google Maps didn't load")
  expect(scripts).toHaveLength(0)
  const loading = Promise.all([google.loadGoogle("zh-TW"), google.loadGoogle("zh-TW")])
  expect(scripts).toHaveLength(1)
  const url = new URL(scripts[0]!.src)
  expect(url.origin + url.pathname).toBe("https://maps.googleapis.com/maps/api/js")
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ key: "a-key", libraries: "places", language: "zh-TW", loading: "async" })
  ;(globalThis as unknown as Record<string, () => void>)[url.searchParams.get("callback")!]!()
  await loading
})

test("a plan with Google's map never loads the script a second time", async () => {
  const google = await site("a-key")
  google.chooseMaps(PAID)
  await google.loadGoogle("en")
  expect(scripts).toHaveLength(0)
})

test("a place Sky finds on Free comes without photos and ratings, which cost more", async () => {
  const google = await site("a-key")
  google.chooseMaps(FREE)
  const fields: string[][] = []
  const at = { displayName: "Osaka Castle", formattedAddress: "Osaka", location: { lat: () => 34.687, lng: () => 135.526 }, photos: [{}], rating: 4.4, userRatingCount: 90_000, fetchFields: async (asked: { fields: string[] }) => void fields.push(asked.fields) }
  const Place = Object.assign(function () { return at }, { searchByText: async () => ({ places: [{ id: "g" }] }) })
  vi.stubGlobal("google", { maps: { importLibrary: async () => ({ Place }) } })
  const { findOnGoogle, detailFields } = (await load("google-find")) as { findOnGoogle(spot: object, area: object, signal: AbortSignal): Promise<object | null>; detailFields(): string[] }
  const osaka = { name: "Osaka", lat: 34.69, lng: 135.5, radiusKm: 15, language: "ja" }
  expect(await findOnGoogle({ name: "Osaka Castle", localName: "", address: "" }, osaka, new AbortController().signal)).toMatchObject({ name: "Osaka Castle", googlePlaceId: "g", lat: 34.687 })
  expect(fields).toEqual([["displayName", "formattedAddress", "location"]])
  google.chooseMaps(PAID)
  expect(detailFields()).toEqual(["displayName", "formattedAddress", "location", "photos", "rating", "userRatingCount"])
})
