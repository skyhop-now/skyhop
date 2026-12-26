/** On an OpenStreetMap trip, Sky and stored places never use Google Places. Paid trips still do. */
import { afterEach, beforeEach, expect, test, vi } from "vitest"

const load = (name: string) => import(/* @vite-ignore */ `../src/lib/${name}.ts`)
vi.mock("../src/lib/hotels", () => ({ loadFilters: () => ({ currency: "USD", adults: 2, rooms: 1 }) }))

type Maps = { maps: "google" | "open"; ratings: boolean }
const FREE: Maps = { maps: "open", ratings: false }
const PAID: Maps = { maps: "google", ratings: true }
const osaka = { name: "Osaka", lat: 34.69, lng: 135.5, radiusKm: 15, language: "ja" }
const castle = { name: "Osaka Castle", localName: "", address: "", kind: "sight", said: "", mustBook: false, source: null }

const photonHit = (name: string, lat: number, lng: number) => ({
  features: [{ geometry: { coordinates: [lng, lat] }, properties: { name, osm_type: "W", osm_id: 1, osm_key: "historic", osm_value: "castle", city: "Osaka" } }],
})

let asked: string[]
beforeEach(() => {
  asked = []
  vi.resetModules()
  vi.stubEnv("VITE_GOOGLE_MAPS_API_KEY", "a-key")
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal("addEventListener", () => {})
  const node = { append: () => {}, appendChild: () => {}, setAttribute: () => {} }
  vi.stubGlobal("document", { documentElement: {}, head: node, createElement: () => ({ ...node, remove: () => {} }), createTextNode: () => node, addEventListener: () => {} })
  vi.stubGlobal("navigator", { language: "en-US", onLine: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function as(plan: Maps) {
  const google = (await load("google")) as { chooseMaps(access: Maps): void }
  google.chooseMaps(plan)
}

test("a Free user's Sky never asks Google Places, and pins the OpenStreetMap match", async () => {
  await as(FREE)
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input)
    asked.push(url)
    if (url.includes("photon") || url.includes("geoapify")) return Response.json(photonHit("Osaka Castle", 34.687, 135.526))
    if (url.includes("googleapis") || url.includes("google.com/maps")) throw new Error(`Google was asked: ${url}`)
    return Response.json([])
  })
  const { locate } = (await load("sky")) as { locate(spot: object, area: object, places: [], signal: AbortSignal): Promise<{ lat: number; lng: number; googlePlaceId?: string } | string> }
  const found = await locate(castle, osaka, [], new AbortController().signal)
  expect(found).toMatchObject({ lat: 34.687, lng: 135.526 })
  expect(found).not.toHaveProperty("googlePlaceId")
  expect(asked.some((url) => url.includes("googleapis") || url.includes("maps.googleapis"))).toBe(false)
})

test("when OpenStreetMap finds nothing, Sky leaves the place out rather than pinning Google", async () => {
  await as(FREE)
  vi.stubGlobal("fetch", async (input: string | URL) => {
    asked.push(String(input))
    if (String(input).includes("googleapis")) throw new Error("Google was asked")
    return Response.json({ features: [] })
  })
  const { locate } = (await load("sky")) as { locate(spot: object, area: object, places: [], signal: AbortSignal): Promise<string> }
  expect(await locate(castle, osaka, [], new AbortController().signal)).toBe("missing")
  expect(asked.some((url) => url.includes("googleapis"))).toBe(false)
})

test("a paid trip still finds Sky's places on Google", async () => {
  await as(PAID)
  const at = { displayName: "Osaka Castle", formattedAddress: "Osaka", location: { lat: () => 34.687, lng: () => 135.526 }, fetchFields: async () => {} }
  const Place = Object.assign(function () { return at }, { searchByText: async () => ({ places: [{ id: "g" }] }) })
  vi.stubGlobal("google", { maps: { importLibrary: async () => ({ Place }) } })
  vi.stubGlobal("fetch", async (input: string | URL) => {
    asked.push(String(input))
    if (String(input).includes("photon") || String(input).includes("nominatim")) throw new Error(`OpenStreetMap was asked: ${input}`)
    return Response.json([])
  })
  const { locate } = (await load("sky")) as { locate(spot: object, area: object, places: [], signal: AbortSignal): Promise<{ googlePlaceId?: string; lat: number } | string> }
  expect(await locate(castle, osaka, [], new AbortController().signal)).toMatchObject({ googlePlaceId: "g", lat: 34.687 })
})

test("on OpenStreetMap, a stored Google place is not shown until it is found again", async () => {
  await as(FREE)
  const { holdsGoogle, shownOnMap, shownPlace } = (await load("osm-places")) as {
    holdsGoogle(place: { googlePlaceId?: string }): boolean
    shownOnMap(places: { id: string; googlePlaceId?: string }[]): { id: string }[]
    shownPlace(place: { name: string; address: string; googlePlaceId?: string }): { address: string; googlePlaceId?: string }
  }
  const google = { id: "a", name: "Osaka Castle", address: "1 Osakajo, Google", lat: 34.687, lng: 135.526, googlePlaceId: "ChIJ", categoryId: "x", createdAt: 1 }
  const osm = { id: "b", name: "Park", address: "Osaka", lat: 34.68, lng: 135.52, categoryId: "x", createdAt: 1 }
  expect(holdsGoogle(google)).toBe(true)
  expect(shownOnMap([google, osm]).map((p) => p.id)).toEqual(["b"])
  expect(shownPlace(google)).toMatchObject({ address: "", googlePlaceId: undefined })
  await as(PAID)
  expect(holdsGoogle(google)).toBe(false)
  expect(shownOnMap([google, osm]).map((p) => p.id)).toEqual(["a", "b"])
})

test("a stored Google place is rewritten from OpenStreetMap, and a miss leaves it unpinned", async () => {
  await as(FREE)
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input)
    asked.push(url)
    if (url.includes("googleapis")) throw new Error("Google was asked")
    const q = new URL(url, "http://localhost").searchParams.get("q")
    if ((url.includes("photon") || url.includes("geoapify")) && q === "Osaka Castle") return Response.json(photonHit("Osaka Castle", 34.6873, 135.5262))
    return Response.json({ features: [] })
  })
  const { reresolveGooglePlaces } = (await load("osm-places")) as {
    reresolveGooglePlaces(places: object[], trip: string, update: (id: string, patch: object) => void, signal: AbortSignal): Promise<void>
  }
  const patches: Record<string, object> = {}
  const castlePlace = { id: "a", name: "Osaka Castle", address: "Google address", lat: 1, lng: 2, googlePlaceId: "ChIJ", categoryId: "x", createdAt: 1 }
  const lost = { id: "b", name: "Nowhere Shop", address: "Google address", lat: 3, lng: 4, googlePlaceId: "ChIJ2", categoryId: "x", createdAt: 1 }
  await reresolveGooglePlaces([castlePlace, lost], "Osaka", (id, patch) => void (patches[id] = patch), new AbortController().signal)
  expect(patches.a).toMatchObject({ lat: 34.6873, lng: 135.5262, googlePlaceId: undefined })
  expect(patches.b).toBeUndefined()
  expect(asked.some((url) => url.includes("googleapis"))).toBe(false)
})
