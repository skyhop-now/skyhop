/**
 * Google Maps Platform settings, read from .env.local (never committed):
 *   VITE_GOOGLE_MAPS_API_KEY=...   (needs Maps JavaScript API + Places API (New))
 *   VITE_GOOGLE_MAPS_MAP_ID=...    (optional; Google's demo map ID is used otherwise)
 * Without a key the app falls back to OpenStreetMap search and the OpenFreeMap basemap.
 */
import { getConfig } from "./api"

export const GOOGLE_MAPS_API_KEY: string = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? ""
export const GOOGLE_MAPS_MAP_ID: string = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID || "DEMO_MAP_ID"
const hasKey = GOOGLE_MAPS_API_KEY.length > 0
/**
 * Whether to use Google Maps. It's a live binding: false once the server says MAPS_DISABLED (see learnMapsSwitch), and then
 * everything that checks it uses OpenStreetMap instead, as it does without a key.
 */
export let useGoogle = hasKey

let asked: Promise<void> | undefined
/**
 * Asks the server once, before the planner shows, whether Google Maps is turned off. If the server can't be asked in time,
 * Google Maps stays as it is, so a slow answer never holds the planner up.
 */
export function learnMapsSwitch(): Promise<void> {
  return (asked ??= Promise.race([
    getConfig().then(
      (config) => {
        if (config.mapsDisabled === true) useGoogle = false
      },
      () => {},
    ),
    new Promise<void>((done) => setTimeout(done, WAIT_MS)),
  ]))
}
const WAIT_MS = 3000
