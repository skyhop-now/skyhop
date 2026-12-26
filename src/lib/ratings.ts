import { useEffect, useSyncExternalStore } from "react"
import { showsRatings } from "./google"
import { placesLibrary } from "./google-photos"

/** What people on Google Maps give a place, from 1 to 5, and how many of them did. */
export type Rating = { stars: number; count: number }

/** Null when nobody rated it. Only for as long as the page is open: Google doesn't allow storing them. */
const ratings = new Map<string, Rating | null>()
const asked = new Set<string>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Asking for these makes a lookup dearer, so they come along with one that's made anyway where that's possible. */
export const RATING_FIELDS = ["rating", "userRatingCount"]

/** What to ask for along with a place: nothing on a plan without ratings, which keeps the lookup cheaper. */
export const ratingFields = () => (showsRatings() ? RATING_FIELDS : [])

export function keepRating({ id, rating, userRatingCount }: Pick<google.maps.places.Place, "id" | "rating" | "userRatingCount">) {
  // It wasn't asked for, which doesn't mean that nobody rated it: a plan with ratings looks it up.
  if (!showsRatings()) return
  ratings.set(id, rating && userRatingCount ? { stars: rating, count: userRatingCount } : null)
  listeners.forEach((tell) => tell())
}

export async function loadRating(id: string) {
  if (!showsRatings() || ratings.has(id) || asked.has(id)) return
  asked.add(id)
  try {
    const { Place } = await placesLibrary(AbortSignal.timeout(10_000))
    const { place } = await new Place({ id }).fetchFields({ fields: RATING_FIELDS })
    keepRating(place)
  } catch {
    // Next time its card opens.
    asked.delete(id)
  }
}

/** A place's rating, if it's known. With `wanted` it's looked up, which costs money, so only for a card someone opened. */
export function useRating(id: string | undefined, wanted: boolean): Rating | null {
  const rating = useSyncExternalStore(subscribe, () => (id && ratings.get(id)) || null)
  useEffect(() => {
    if (showsRatings() && wanted && id) void loadRating(id)
  }, [id, wanted])
  return rating
}
