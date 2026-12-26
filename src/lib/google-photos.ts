import { distanceKm } from "./geo"
import { usesGoogle } from "./google"
import type { Candidate } from "./types"

/** The Maps script loads in the background; wait for it rather than giving up on the first card. */
export async function placesLibrary(signal: AbortSignal) {
  for (let i = 0; i < 50; i++) {
    signal.throwIfAborted()
    const load = globalThis.google?.maps?.importLibrary
    if (load) return (await load("places")) as google.maps.PlacesLibrary
    // On a plan without Google's map it only loads for Sky (loadGoogle), and is never waited for.
    if (!usesGoogle()) break
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error("Google Maps didn't load")
}

/** Photos that came along when a place was found, which saves asking again. */
const photosOf = new Map<string, google.maps.places.Photo[]>()
export const keepPhotos = ({ id, photos }: google.maps.places.Place) => void (photos && photosOf.set(id, photos))

async function findGooglePlace(place: Candidate, field: "photos" | "reviews", signal: AbortSignal) {
  const { Place } = await placesLibrary(signal)
  let found: google.maps.places.Place | undefined
  if (place.googlePlaceId) {
    found = new Place({ id: place.googlePlaceId })
    await found.fetchFields({ fields: [field] })
  } else {
    const { places } = await Place.searchByText({
      textQuery: place.name,
      fields: [field, "location"],
      locationBias: { center: { lat: place.lat, lng: place.lng }, radius: 300 },
      maxResultCount: 1,
    })
    const at = places[0]?.location
    // The location is only a preference to Google, so make sure this is the same place.
    if (at && distanceKm(place, { lat: at.lat(), lng: at.lng() }) < 0.3) found = places[0]
  }
  return found
}

/** What Google's reviewers wrote: at most five reviews. */
export async function findGoogleReviews(place: Candidate, signal: AbortSignal): Promise<string[]> {
  const found = await findGooglePlace(place, "reviews", signal)
  return (found?.reviews ?? []).flatMap((r) => (r.text ? [r.text] : []))
}

/**
 * What to tell a photo's site about ours. Google only gives its photos to the sites our key is for, so it has to know.
 * Others don't, and some refuse photos that are shown on another site.
 */
export const referrerFor = (image: string) => (image.startsWith("https://places.googleapis.com/") ? "strict-origin-when-cross-origin" : "no-referrer")

/** The top Google Maps photo of a place, which covers restaurants and shops that Wikipedia doesn't. */
export async function findGooglePhoto(place: Candidate, signal: AbortSignal): Promise<{ image: string; credit: string } | null> {
  const kept = place.googlePlaceId ? photosOf.get(place.googlePlaceId) : undefined
  const photo = (kept ?? (await findGooglePlace(place, "photos", signal))?.photos)?.[0]
  if (!photo) return null
  const authors = photo.authorAttributions.map((a) => a.displayName).join(", ")
  return { image: photo.getURI({ maxWidth: 576 }), credit: [authors, "Google"].filter(Boolean).join(" · ") }
}
