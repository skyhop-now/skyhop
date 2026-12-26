import { distanceKm, isCalled, plain, type Named } from "./geo"
import { loadGoogle, showsRatings } from "./google"
import { keepPhotos, placesLibrary } from "./google-photos"
import { msg, searchLanguage } from "./i18n"
import { keepRating, ratingFields } from "./ratings"
import type { Candidate } from "./types"

/** Looks alike in Latin letters: "Jouroku" and "Joroku" are the same name written down differently. */
function isAlike(a: string, b: string) {
  if (!/^[\p{Script=Latin}\p{N}]+$/u.test(a + b)) return false
  const pairs = (s: string) => Array.from({ length: Math.max(s.length - 1, 0) }, (_, i) => s.slice(i, i + 2))
  const [mine, theirs] = [pairs(a), pairs(b)]
  const total = mine.length + theirs.length
  const shared = mine.filter((p) => {
    const i = theirs.indexOf(p)
    if (i >= 0) theirs.splice(i, 1)
    return i >= 0
  }).length
  return total > 0 && (2 * shared) / total >= 0.7
}

/** "麺屋 丈六 難波店" is "麺屋 丈六". Google often leaves out which branch it is. */
const withoutBranch = (name: string) => name.replace(/\s+\S+[店점]$/u, "")

/** Google puts another name in brackets: "Taichung Public Main Library (Taichung Green Museumbrary)". Each counts. */
const namesIn = (name: string) => [name, name.replace(/[(（][^)）]*[)）]/g, " "), ...Array.from(name.matchAll(/[(（]([^)）]+)[)）]/g), (m) => m[1])]

/** Whether Google's name for a place is one of these. */
export function isNamed(onMap: string, names: string[]) {
  const wanted = names.map(plain).filter(Boolean)
  return namesIn(onMap)
    .map(plain)
    .some((found) => found && wanted.some((name) => isCalled(found, name) || isAlike(found, name)))
}

const wordsOf = (name: string) => name.split(/[^\p{L}\p{M}\p{N}]+/u).map(plain).filter(Boolean)

/** "Basílica de la Sagrada Família" has all of "Sagrada Família" in it. One word alone, like "Ramen", says too little. */
function hasWhole(onMap: string, wanted: string) {
  const words = wordsOf(wanted)
  return words.length > 1 && words.join("").length >= 8 && ` ${wordsOf(onMap).join(" ")} `.includes(` ${words.join(" ")} `)
}

/** "MoMA" is "The Museum of Modern Art". */
const isShortFor = (wanted: string, onMap: string) =>
  /^(?=.*\p{Lu}.*\p{Lu})\p{L}{3,6}$/u.test(wanted) &&
  plain(wanted) ===
    wordsOf(onMap.replace(/^the\s/i, ""))
      .map((word) => word[0])
      .join("")

/** Also names that only fit loosely, so just for what Google puts first: "Tokyo Tower" is in "Tokyo Tower Hotel" too. */
export const isLikelyNamed = (onMap: string, names: string[]) => isNamed(onMap, names) || names.some((name) => hasWhole(onMap, name) || isShortFor(name.trim(), onMap))

/** Its name in English. Some names have more in front in the local language: "二条城", Nijo Castle, is "元離宮二条城". */
async function englishName(id: string) {
  const { Place } = await placesLibrary(AbortSignal.timeout(3000))
  const { place } = await new Place({ id, requestedLanguage: "en" }).fetchFields({ fields: ["displayName"] })
  return place.displayName ?? ""
}

/** The trip keeps the address in the language someone reads. */
export function inMyLanguage(candidate: Candidate): Promise<Candidate> {
  const id = candidate.googlePlaceId!
  let found = translated.get(id)
  if (!found) translated.set(id, (found = translate(candidate)))
  return found
}
const translated = new Map<string, Promise<Candidate>>()

async function translate(candidate: Candidate): Promise<Candidate> {
  try {
    const { Place } = await placesLibrary(AbortSignal.timeout(3000))
    const { place } = await new Place({ id: candidate.googlePlaceId!, requestedLanguage: searchLanguage() }).fetchFields({ fields: ["formattedAddress"] })
    return { ...candidate, address: place.formattedAddress ?? candidate.address }
  } catch {
    return candidate
  }
}

/** What's asked about a place. Its photos and ratings only on a plan that shows them: ratings make the lookup dearer. */
export const detailFields = () => ["displayName", "formattedAddress", "location", ...(showsRatings() ? ["photos"] : []), ...ratingFields()]

/** How many of Google's results to look at. The right one is sometimes second, after a more famous place with a similar name. */
const RESULTS = 3

/** Hong Kong from Taiwan, but not Kansas: a name alone is found all over the world. */
const WIDER_KM = 1000

/**
 * The place with this name on Google Maps, or null when Google comes up with others. Google charges nothing for the
 * search itself, as it only asks for ids, and then for one set of details, or a few when the first name differs.
 */
export async function findOnGoogle(
  spot: { name: string; localName: string; address: string },
  area: { name: string; lat: number; lng: number; radiusKm: number; language: string },
  signal: AbortSignal,
  /** Looks in the wider region. For a place someone asks for by name, which may be somewhere else than Sky thought. */
  wider = false,
): Promise<Named | null> {
  // Sky's places are found here on every plan, also one whose map is OpenStreetMap's.
  await loadGoogle(searchLanguage())
  signal.throwIfAborted()
  const { Place } = await placesLibrary(signal)
  const radiusKm = wider ? WIDER_KM : area.radiusKm
  // Google answers with the name in the language it's asked in, so that's the one to compare.
  const name = spot.localName || spot.name
  const language = spot.localName ? area.language : searchLanguage()
  const dLat = radiusKm / 111
  const dLng = dLat / Math.max(Math.cos((area.lat * Math.PI) / 180), 0.1)
  const { places } = await Place.searchByText({
    textQuery: wider ? name : [name, spot.address || area.name].join(" "),
    fields: ["id"],
    language,
    locationRestriction: { north: area.lat + dLat, south: area.lat - dLat, east: area.lng + dLng, west: area.lng - dLng },
    maxResultCount: RESULTS,
  })
  const names = [name, withoutBranch(name), spot.name]
  for (const [rank, { id }] of places.entries()) {
    signal.throwIfAborted()
    const place = new Place({ id, requestedLanguage: language })
    await place.fetchFields({ fields: detailFields() })
    signal.throwIfAborted()
    const at = place.location && { lat: place.location.lat(), lng: place.location.lng() }
    if (!at || distanceKm(at, area) > radiusKm) continue
    const onMap = place.displayName ?? ""
    const fits = rank > 0 ? isNamed(onMap, names) : isLikelyNamed(onMap, names) || (language !== "en" && isLikelyNamed(await englishName(id), [spot.name]))
    if (!fits) continue
    signal.throwIfAborted()
    if (showsRatings()) keepPhotos(place)
    keepRating(place)
    const candidate = { name: spot.name, address: place.formattedAddress ?? (wider ? "" : area.name), ...at, googlePlaceId: id }
    return {
      ...candidate,
      resolve: () => (language === searchLanguage() ? Promise.resolve(candidate) : inMyLanguage(candidate)),
    }
  }
  return null
}

/** A place someone clicked on Google's map, in the language they read. */
export async function placeOnGoogle(id: string): Promise<Candidate> {
  const { Place } = await placesLibrary(AbortSignal.timeout(10_000))
  const { place } = await new Place({ id, requestedLanguage: searchLanguage() }).fetchFields({ fields: detailFields() })
  keepPhotos(place)
  keepRating(place)
  if (!place.location || !place.displayName) throw new Error(msg("Google didn't return a location for this place"))
  return { name: place.displayName, address: place.formattedAddress ?? "", lat: place.location.lat(), lng: place.location.lng(), googlePlaceId: id }
}
