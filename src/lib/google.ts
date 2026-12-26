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

/** What a plan gets of Google Maps on a site with this key or without. Sky finds places on the same map the trip shows. */
export const mapsFor = (access: Maps, key = hasKey) => {
  const map = key && access.maps === "google"
  return { map, ratings: map && access.ratings, sky: map }
}

/** Nothing of Google until the account says what its plan has. */
let now = mapsFor({ maps: "open", ratings: false })

/** Once for a visit, before the planner shows: Google's map can't be swapped for another without loading the page again. */
export const chooseMaps = (access: Maps) => void (now = mapsFor(access))

/** Google's map and search, and not OpenStreetMap's. */
export const usesGoogle = () => now.map
/** Google's ratings, photos and reviews of a place. */
export const showsRatings = () => now.ratings
/** Sky's places are found on Google only when the trip is shown on Google's map. */
export const findsOnGoogle = () => now.sky
