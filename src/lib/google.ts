import type { Access } from "@shared/api"

/**
 * Google Maps Platform settings, read from .env.local (never committed):
 *   VITE_GOOGLE_MAPS_API_KEY=...   (needs Maps JavaScript API + Places API (New))
 *   VITE_GOOGLE_MAPS_MAP_ID=...    (optional; Google's demo map ID is used otherwise)
 * Without a key the app falls back to OpenStreetMap search and the OpenFreeMap basemap. So it does for someone whose
 * plan has no Google Maps: every place looked up there costs money.
 */
export const GOOGLE_MAPS_API_KEY: string = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? ""
export const GOOGLE_MAPS_MAP_ID: string = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID || "DEMO_MAP_ID"
const hasKey = GOOGLE_MAPS_API_KEY.length > 0

export type Maps = Pick<Access, "maps" | "ratings">

/** What a plan gets of Google Maps on a site with this key or without. */
export const mapsFor = (access: Maps, key = hasKey) => ({ map: key && access.maps === "google", ratings: key && access.maps === "google" && access.ratings, sky: key })

/** Nothing of Google until the account says what its plan has. */
let now = mapsFor({ maps: "open", ratings: false })

/** Once for a visit, before the planner shows: Google's map can't be swapped for another without loading the page again. */
export const chooseMaps = (access: Maps) => void (now = mapsFor(access))

/** Google's map and search, and not OpenStreetMap's. */
export const usesGoogle = () => now.map
/** Google's ratings, photos and reviews of a place. */
export const showsRatings = () => now.ratings
/** Sky's places are found on Google on every plan, or a free try would show less than what's sold. */
export const findsOnGoogle = () => now.sky

let loading: Promise<void> | undefined

/** Loads Google's script without its map, for what Sky finds on a plan with OpenStreetMap. Nothing else may ask for it. */
export function loadGoogle(language: string): Promise<void> {
  if (usesGoogle() || typeof globalThis.google?.maps?.importLibrary === "function") return Promise.resolve()
  return (loading ??= new Promise<void>((resolve, reject) => {
    const callback = "skyhopMapsLoaded"
    ;(globalThis as unknown as Record<string, () => void>)[callback] = resolve
    const script = document.createElement("script")
    script.async = true
    script.src = `https://maps.googleapis.com/maps/api/js?${new URLSearchParams({ key: GOOGLE_MAPS_API_KEY, v: "weekly", loading: "async", libraries: "places", language, callback })}`
    script.onerror = () => {
      script.remove()
      loading = undefined
      reject(new Error("Google Maps didn't load"))
    }
    document.head.append(script)
  }))
}
