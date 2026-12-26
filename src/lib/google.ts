import type { Access } from "@shared/api"

/**
 * Google Maps Platform settings, read from .env.local (never committed):
 *   VITE_GOOGLE_MAPS_API_KEY=...   (needs Maps JavaScript API + Places API (New))
 *   VITE_GOOGLE_MAPS_MAP_ID=...    (optional; Google's demo map ID is used otherwise)
 * Without a key the app falls back to OpenStreetMap search and the OpenFreeMap basemap. So it does for a trip whose
 * host's plan has no Google Maps: every place looked up there costs money.
 */
export const GOOGLE_MAPS_API_KEY: string = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? ""
export const GOOGLE_MAPS_MAP_ID: string = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID || "DEMO_MAP_ID"
const hasKey = GOOGLE_MAPS_API_KEY.length > 0

export type Maps = Pick<Access, "maps" | "ratings">

/** What a plan gets of Google Maps on a site with this key or without. */
export const mapsFor = (access: Maps, key = hasKey) => ({ map: key && access.maps === "google", ratings: key && access.maps === "google" && access.ratings, sky: key })

/** Nothing of Google until the account says what its plan has. */
let now = mapsFor({ maps: "open", ratings: false })
/** Google's script can only load in one language. Once it has, a later language needs the page again. */
let googleLanguage: string | null = null

/**
 * For the open trip: Google's map when its host's plan has it, otherwise OpenStreetMap. Called again when they
 * switch trips, so a Free guest gets Google in a paid host's trip and OpenStreetMap in their own.
 */
export const chooseMaps = (access: Maps) => void (now = mapsFor(access))

/** Google's map and search, and not OpenStreetMap's. */
export const usesGoogle = () => now.map
/** Google's ratings, photos and reviews of a place. */
export const showsRatings = () => now.ratings
/** Sky's places are found on Google on every plan, or a free try would show less than what's sold. */
export const findsOnGoogle = () => now.sky
/** Google Maps was loaded in this visit, so a language change has to reload even on OpenStreetMap. */
export const loadedGoogle = () => googleLanguage !== null
/** True when Google is already in the page in another language, which a reload is the only way to change. */
export const googleNeedsReload = (language: string) => googleLanguage !== null && googleLanguage !== language
/** Remembers the language Google's map or Sky's lookup loaded in. */
export const noteGoogleLanguage = (language: string) => {
  googleLanguage ??= language
}

let loading: Promise<void> | undefined

/** Loads Google's script without its map, for what Sky finds on a plan with OpenStreetMap. Nothing else may ask for it. */
export function loadGoogle(language: string): Promise<void> {
  if (usesGoogle() || typeof globalThis.google?.maps?.importLibrary === "function") return Promise.resolve()
  noteGoogleLanguage(language)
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
