import { beforeEach, expect, test, vi } from "vitest"

type Place = { name: string; address: string; lat: number; lng: number; googlePlaceId?: string }
type Load = (place: Place, options: { restaurant?: boolean }, signal: AbortSignal) => Promise<{ image: string | null; description: string | null }>
// Named here, so the checks for the server's code don't follow it into the browser's.
const FILE = "../src/lib/place-info.ts"

const google = vi.hoisted(() => ({ photo: vi.fn(), photos: true }))
vi.mock("../src/lib/google", () => ({ showsRatings: () => google.photos }))
vi.mock("../src/lib/google-photos", () => ({ findGooglePhoto: google.photo }))
vi.mock("../src/lib/yelp-photos", () => ({ findYelpPhoto: async () => null }))
vi.mock("../src/lib/i18n", () => ({ getLang: () => "en", locale: () => "en-US" }))

const place = { name: "Kio Ramen", address: "Namba", lat: 34.66, lng: 135.5, googlePlaceId: "g" }
let load: Load

beforeEach(async () => {
  vi.resetModules()
  google.photo.mockReset().mockResolvedValue({ image: "https://i/1.jpg", credit: "Google" })
  google.photos = true
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} })
  // Wikipedia and Commons have nothing.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})))
  ;({ loadPlaceInfo: load } = (await import(/* @vite-ignore */ FILE)) as { loadPlaceInfo: Load })
})

test("a Google photo is asked for once, also after the place is saved as a restaurant", async () => {
  const { signal } = new AbortController()
  for (const options of [{}, {}, { restaurant: true }, { restaurant: true }]) expect((await load(place, options, signal)).image).toBe("https://i/1.jpg")
  expect(google.photo).toHaveBeenCalledOnce()
})

test("there's still a photo when Wikipedia can't be reached", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("wikipedia.org") ? Promise.reject(new TypeError("Failed to fetch")) : Response.json({}))))
  expect((await load(place, {}, new AbortController().signal)).image).toBe("https://i/1.jpg")
})

test("a plan without Google's photos asks for none, and a plan with them looks again later", async () => {
  const kept: Record<string, string> = {}
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept[key] ?? null, setItem: (key: string, value: string) => void (kept[key] = value) })
  const { signal } = new AbortController()
  google.photos = false
  // A place saved from Google's map on a paid plan, opened on Free.
  expect((await load(place, {}, signal)).image).toBeNull()
  expect(google.photo).not.toHaveBeenCalled()
  // Kept without one, which must not hide the photo once they pay. One saved from OpenStreetMap has no Google id.
  google.photos = true
  vi.resetModules()
  ;({ loadPlaceInfo: load } = (await import(/* @vite-ignore */ FILE)) as { loadPlaceInfo: Load })
  expect((await load(place, {}, signal)).image).toBe("https://i/1.jpg")
  expect((await load({ ...place, name: "Kio Ramen Honten", googlePlaceId: undefined }, {}, signal)).image).toBe("https://i/1.jpg")
  expect(google.photo).toHaveBeenCalledTimes(2)
})

test("Google hears which site shows its photo, and others don't", async () => {
  const { referrerFor } = await vi.importActual<{ referrerFor: (image: string) => string }>("../src/lib/google-photos")
  expect(referrerFor("https://places.googleapis.com/v1/places/a/photos/b/media?key=c")).toBe("strict-origin-when-cross-origin")
  expect(referrerFor("https://upload.wikimedia.org/a.jpg")).toBe("no-referrer")
})

test.each([
  ["Boomerang", "Thrown tool and weapon", "A boomerang is a thrown tool.", false],
  ["Mott 32", "International restaurant chain", "Mott 32 is a Cantonese restaurant.", true],
  ["Lan Fong", "Business", "Lan Fong sells milk tea in Hong Kong.", true],
])("an article without a location has to be about a place: %s", async (title, description, extract, fits) => {
  // As Wikipedia finds it by name, but not nearby.
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.includes("generator=search") ? { query: { pages: [{ title, description, extract, thumbnail: { source: "https://w/1.jpg" } }] } } : {})))
  const found = await load({ ...place, name: title, address: "LKF Tower, 55 D'Aguilar St, Central, Hong Kong" }, {}, new AbortController().signal)
  expect([found.image, found.description]).toEqual(fits ? ["https://w/1.jpg", extract] : ["https://i/1.jpg", null])
})
