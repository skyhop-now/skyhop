import { findNamed } from "./geo"
import { usesGoogle } from "./google"
import type { Place } from "./types"

/**
 * Google Places content may not be shown on OpenStreetMap. A place with a Google id was found there, so on an
 * OpenStreetMap trip it is looked up again and kept with OpenStreetMap's coordinates and address.
 */

/** This place still holds Google's coordinates or address, and this trip is on OpenStreetMap. */
export const holdsGoogle = (place: Pick<Place, "googlePlaceId">) => !usesGoogle() && !!place.googlePlaceId

/** Places whose pins may go on the map that's showing. */
export const shownOnMap = (places: Place[]) => (usesGoogle() ? places : places.filter((p) => !holdsGoogle(p)))

/** What the sidebar and cards may say: no Google address until OpenStreetMap has found the place. */
export const shownPlace = (place: Place): Place => (holdsGoogle(place) ? { ...place, address: "", googlePlaceId: undefined } : place)

const looking = new Set<string>()

/** An area around the places already found on OpenStreetMap. Google coordinates are not used, even as a hint. */
async function areaOf(places: Place[], tripName: string, signal: AbortSignal) {
  const osm = places.filter((p) => !p.googlePlaceId)
  if (osm.length) {
    const lat = osm.reduce((n, p) => n + p.lat, 0) / osm.length
    const lng = osm.reduce((n, p) => n + p.lng, 0) / osm.length
    return { name: tripName, lat, lng, radiusKm: 80 }
  }
  if (tripName) {
    const found = await findNamed([tripName], { lat: 20, lng: 0, radiusKm: 20_000 }, signal).catch(() => null)
    if (found) return { name: tripName, lat: found.lat, lng: found.lng, radiusKm: 80 }
  }
  return { name: tripName, lat: 20, lng: 0, radiusKm: 20_000 }
}

/**
 * Looks up Google-sourced places on OpenStreetMap and saves what it finds. A miss leaves the place in the list, without
 * a pin, so nothing of Google's is drawn on OpenStreetMap.
 */
export async function reresolveGooglePlaces(
  places: Place[],
  tripName: string,
  update: (id: string, patch: Partial<Omit<Place, "id" | "createdAt">>) => void,
  signal: AbortSignal,
) {
  if (usesGoogle()) return
  const pending = places.filter((p) => p.googlePlaceId && !looking.has(p.id))
  if (!pending.length) return
  const area = await areaOf(places, tripName, signal)
  for (const place of pending) {
    signal.throwIfAborted()
    looking.add(place.id)
    try {
      const found = await findNamed([place.name], area, signal)
      if (!found) continue
      const at = await found.resolve().catch(() => found)
      update(place.id, { address: at.address, lat: at.lat, lng: at.lng, wikidata: at.wikidata, website: at.website, googlePlaceId: undefined })
    } catch {
      signal.throwIfAborted()
    } finally {
      looking.delete(place.id)
    }
  }
}
