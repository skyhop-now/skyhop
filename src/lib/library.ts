import { useSyncExternalStore } from "react"
import { toast } from "sonner"
import { FIRST_CATEGORIES, Language, LIMITS, StayFilters, UpdateSettings } from "../../shared/api"
import type { Access, Display, FullItinerary, ItinerarySummary, Settings, Trip, Whom } from "@shared/api"
import type { z } from "zod"
import { acceptInvitation, ApiRequestError, CONFIRMED_KEY, createItinerary as sendItinerary, errorText, getItineraries, getItinerary, getMe, getVersion, joinWithCode, makeCode, removePeople, sendInvitation, updateMe, updateSettings, uploadAvatar } from "./api"
import { applyChange, cleanItineraryName, downloadItinerary, newItinerary, toTrip, type Itinerary } from "./itinerary"
import { chooseMaps, googleNeedsReload, mapsFor, noteGoogleLanguage, usesGoogle } from "./google"
import { defaultName, getLang, msg, searchLanguage, setLang, t, type Lang } from "./i18n"
import { lookAgain } from "./presence"
import { PLAN_NAMES, seePlans } from "./plans"
import { goPay, planAfterPolar } from "./purchase"
import { keepStarter, keptStarter, setWelcome, STARTERS } from "./starter"
import { count } from "./metrics"
import { moveHeld, openOutbox, USER_KEY, type Change, type Entry, type Outbox } from "./sync"

/** `name` is null until it's given one. */
type Item = { id: string; name: string | null; placeCount: number; /** Only when others are in it or invited. */ role?: "host" | "guest"; /** Its host's plan doesn't keep it: the server refuses changes. */ readOnly?: true }

/** Every itinerary in the account, in the order they were made, and which one is open here. */
export type Library = { currentId: string; items: Item[] }

type Data = {
  settings: Settings
  /** What their plan allows. */
  access: Access
  library: Library
  /** The open itinerary. */
  trip: FullItinerary
  /** Goes up when another trip takes the open one's place, so the planner starts over. */
  session: number
}

let data: Data | null = null
/** Changes to trips and settings, on their way to the server. */
let box: Outbox
const listeners = new Set<() => void>()
const listen = (changed: () => void) => {
  listeners.add(changed)
  return () => void listeners.delete(changed)
}
function set(next: Partial<Data>) {
  data = { ...data!, ...next }
  listeners.forEach((changed) => changed())
}

/** Null until `start` has loaded it. */
export const useData = () => useSyncExternalStore(listen, () => data)
export const getSettings = () => data?.settings
export const getAccess = () => data?.access
/** What their plan allows. The server decides; this is for showing it. */
export const useAccess = () => useSyncExternalStore(listen, () => data?.access)
export const getLibrary = () => data!.library
/** The open itinerary, for changes that depend on what's there now. */
export const getTrip = () => data!.trip

/** A name, or what an itinerary without one is called. */
export const nameOr = (name: string | null) => name ?? t("My itinerary")
export const nameOf = ({ currentId, items }: Library) => nameOr(items.find((i) => i.id === currentId)?.name ?? null)

/** Someone else's, which they joined. */
export const isHost = ({ currentId, items }: Library) => items.find((i) => i.id === currentId)?.role === "host"
export const isGuest = ({ currentId, items }: Library) => items.find((i) => i.id === currentId)?.role === "guest"
/** The open one can be read and deleted, not changed: their plan, or its host's, doesn't keep it. */
export const isReadOnly = ({ currentId, items }: Library) => items.find((i) => i.id === currentId)?.readOnly === true

/** Those they joined don't count towards how many their plan keeps. */
const ownCount = (items: Item[]) => items.filter((i) => i.role !== "guest").length
const isFull = (items: Item[]) => ownCount(items) >= Math.min(data!.access.trips, LIMITS.itineraries) || items.length >= LIMITS.itineraries
/** Starting a new one only gives a blank one of their own a name, which always works. */
const reusesOpen = () => isBlank(data!.trip) && !data!.library.items.some((i) => i.id === data!.trip.id && (i.role || i.readOnly))
/** Whether "New Itinerary" would work. The server decides: this is for saying so first. */
export const canCreate = () => !isFull(data!.library.items) || reusesOpen()
/** Their plan keeps fewer trips than the most there can be. */
export const isOnSmallPlan = () => data!.access.trips < LIMITS.itineraries

/** What the sidebar is headed: the open itinerary's name, or an invitation when starting fresh. */
export function titleOf(library: Library, isEmpty: boolean) {
  const unnamed = !library.items.find((i) => i.id === library.currentId)?.name
  return isEmpty && unnamed ? t("Hopping to…") : nameOf(library)
}

const FIRST_COLORS = FIRST_CATEGORIES.map((c) => c.color)
/** What they were at first. Trips from then keep them. */
const OLD_COLORS = ["#3b82f6", "#f59e0b", "#10b981"]
const FIRST_NAMES = FIRST_CATEGORIES.map((c) => c.name)
const OLD_NAMES = ["Destinations", "Places to Stay", "Places to Eat"]

const isFirst = (categories: Trip["categories"]) =>
  categories.length === FIRST_CATEGORIES.length &&
  FIRST_CATEGORIES.every((f, i) => categories[i].id === f.id) &&
  [FIRST_NAMES, OLD_NAMES].some((names) => names.every((name, i) => categories[i].name === name)) &&
  [FIRST_COLORS, OLD_COLORS].some((colors) => colors.every((color, i) => categories[i].color === color))

/** Nothing in it yet and never named, like the one left after deleting the last itinerary. */
export const isBlank = ({ name, categories, places, days, budget }: Omit<Trip, "display"> & { name: string | null }) =>
  !name && !places.length && !days.length && !budget && isFirst(categories)

// ---- Loading ----

const leave = () => location.replace("/login")
/** For after leaving: the page is about to go, so nothing more should happen. */
const never = () => new Promise<never>(() => {})

/** Runs a read. Without a session, goes to log in instead of failing. */
async function signedIn<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    if (!(e instanceof ApiRequestError) || e.status !== 401) throw e
    leave()
    return never()
  }
}

/** Reads from the server, along with every change it may not have had yet, to put on top. */
async function read<T>(get: () => Promise<T>): Promise<[T, Entry[]]> {
  box.commit()
  const changes = new Map(box.pending().map((e) => [e.id, e]))
  const stop = box.onAdd((e) => changes.set(e.id, e))
  try {
    const answer = await signedIn(get)
    for (const e of box.pending()) changes.set(e.id, e) // other tabs'
    return [answer, [...changes.values()].sort((a, b) => (a.id < b.id ? -1 : 1))]
  } finally {
    stop()
  }
}

async function fetchTrip(id: string): Promise<FullItinerary> {
  const [found, changes] = await read(() =>
    getItinerary(id).catch((e: unknown) => {
      if (e instanceof ApiRequestError && e.status === 404) return null
      throw e
    }),
  )
  // Made here, and not sent yet.
  const made = changes.find((c) => c.path === "/itineraries" && (c.body as { id: string }).id === id)
  const own = data?.access
  const base = found ?? (made && newItinerary({ ...(made.body as Parameters<typeof newItinerary>[0]), maps: own?.maps, ratings: own?.ratings }))
  if (!base) throw new Error(msg("This itinerary was deleted."))
  return withMaps(changes.reduce(applyChange, base), own)
}

/** The trip's map, from the server. An older answer without it falls back to their own plan. */
const mapsOfTrip = (trip: FullItinerary, access?: Access): Pick<Access, "maps" | "ratings"> =>
  trip.maps ? { maps: trip.maps, ratings: trip.ratings } : { maps: access?.maps ?? "open", ratings: access?.ratings ?? false }

const withMaps = (trip: FullItinerary, access?: Access): FullItinerary => ({ ...trip, ...mapsOfTrip(trip, access) })

/** Picks the map for this trip. True when the map itself changed, so the planner has to start over. */
function applyTripMaps(trip: FullItinerary, access: Access) {
  const next = mapsOfTrip(trip, access)
  const wanted = mapsFor(next)
  const was = usesGoogle()
  chooseMaps(next)
  if (wanted.map) {
    const language = searchLanguage()
    if (googleNeedsReload(language)) {
      location.reload()
      return true
    }
    noteGoogleLanguage(language)
  }
  return was !== wanted.map
}

const toItem = ({ id, name, placeCount, role, readOnly }: ItinerarySummary): Item => ({ id, name, placeCount, ...(role && { role }), ...(readOnly && { readOnly }) })

function applyToItems(items: Item[], { method, path, body }: Change): Item[] {
  const [, root, id, inside] = path.split("/")
  if (root !== "itineraries" || inside) return items
  if (method === "POST") {
    const made = body as { id: string; name: string | null; trip?: Trip }
    return items.some((i) => i.id === made.id) ? items : [...items, { id: made.id, name: made.name, placeCount: made.trip?.places.length ?? 0 }]
  }
  if (method === "DELETE") return items.filter((i) => i.id !== id)
  const { name } = body as { name?: string }
  return name ? items.map((i) => (i.id === id ? { ...i, name } : i)) : items
}

/** The list is read before the trip, which may have been renamed since. */
const withName = (items: Item[], { id, name }: FullItinerary) => items.map((i) => (i.id === id ? { ...i, name } : i))

/** Which itinerary a change opens, if it does. */
const opens = ({ path, body }: Change) => {
  if (path === "/me/settings") return (body as Partial<Settings>).currentItineraryId
  return path === "/itineraries" ? (body as { id: string }).id : undefined
}

/** Counts loads and changes of itinerary: an answer that arrives after a newer one began is ignored. */
let turn = 0

const readList = () => read(getItineraries)

/** Loads the list and an itinerary: the one that's open here if it still exists, or the account's current one. */
async function load(settings: Settings, access: Access, keep?: string, listed?: Awaited<ReturnType<typeof readList>>) {
  const mine = ++turn
  const [list, changes] = listed ?? (await readList())
  const items = changes.reduce(applyToItems, list.itineraries.map(toItem))
  const wanted = [keep, changes.map(opens).findLast((id) => id), list.currentId, items[0]?.id]
  const id = wanted.find((id) => items.some((i) => i.id === id))
  // The open one was deleted, or they're not in it any more.
  const lost = data && !items.some((i) => i.id === data!.trip.id) ? data.library : null
  if (!id) {
    if (!lost) throw new Error(msg("Couldn't find your itineraries. Try again."))
    if (mine !== turn) return
    set({ library: { ...lost, items: [] } })
    openNew(null)
    return sayLost(lost)
  }
  const trip = await fetchTrip(id)
  if (mine !== turn) return
  const isSame = data?.trip.id === id
  const swapped = applyTripMaps(trip, access)
  set({
    settings,
    access,
    library: { currentId: id, items: withName(items, trip) },
    trip: isSame ? { ...trip, display: data!.trip.display } : trip,
    session: (data?.session ?? 0) + Number(!isSame || swapped),
  })
  if (lost) sayLost(lost)
}

function sayLost(library: Library) {
  // Also why the last change wasn't saved, if there was one.
  toast.dismiss("not-saved")
  toast.warning(t(isGuest(library) ? "You're not in this itinerary anymore" : "This itinerary was deleted somewhere else"), { id: "lost" })
}

/** Loads the list and trip again, after the server turned down a change. */
async function reload() {
  if (data) await load(data.settings, data.access, data.trip.id).catch(() => {})
}

const DROPPED_KEY = "skyhop:dropped"

function openBox(userId: string) {
  return openOutbox(userId, {
    onDrop: ({ id }, error) => {
      // What their plan doesn't allow comes with the way to one that does.
      const plans = error instanceof ApiRequestError && error.code === "plan_required" && !isGuest(data?.library ?? { currentId: "", items: [] })
      toast.error(t("Couldn't save a change"), { id: "not-saved", description: errorText(error), ...(plans && { action: { label: t("See Plans"), onClick: seePlans } }) })
      try {
        localStorage.setItem(DROPPED_KEY, id) // it may have been another tab's
      } catch {
        // They'll catch up when they're next looked at.
      }
      // Their plan may have ended while the page was open: what it shows of it catches up too.
      void reload().then(() => {
        if (error instanceof ApiRequestError && error.code === "plan_required") void refreshAccess()
      })
    },
    onSignedOut: leave,
    onTrouble: (stuck) => {
      if (!stuck) return void toast.dismiss("offline")
      const description = t(box.unsaved ? "Keep this page open: some changes don't fit in this browser's storage." : "Your changes are kept on this device and saved once you're back.")
      toast.warning(t("Can't reach SkyHop"), { id: "offline", duration: Infinity, closeButton: true, description })
    },
  })
}

let starting: Promise<void> | null = null
/** Loads the account. Throws an error for `errorText`. */
export const start = () => (starting ??= begin().finally(() => (starting = null)))

async function begin() {
  if (data) return
  const me = await signedIn(getMe)
  const userId = me.user.id
  try {
    localStorage.setItem(USER_KEY, userId)
  } catch {
    localStorage.removeItem(USER_KEY) // full: better no name than the wrong one
  }
  await goPay().catch((e: unknown) => void toast.error(t("Couldn't open the payment page"), { description: errorText(e) }))
  const polar = await planAfterPolar(me.access)
  const access = polar && polar !== "waiting" ? polar.access : me.access
  if (polar === "waiting") toast.info(t("Your payment is on its way"), { description: t("Your plan starts as soon as it arrives. This can take a few minutes.") })
  else if (polar?.isNew && access.plan && access.plan !== "free") toast.success(t("You're on {plan}", { plan: t(PLAN_NAMES[access.plan]) }))
  // Until the trip is here: then its host's plan decides.
  chooseMaps(access)
  // From when Free kept trips in the tab only: one that was open through the update is saved now.
  moveHeld(userId)
  box = openBox(userId)
  let settings = box.pending().reduce((s, { path, body }) => (path === "/me/settings" ? { ...s, ...(body as Partial<Settings>) } : s), me.settings)
  // Usually there's nothing to send. When there is, what's loaded next should have it.
  await box.settle(4000)
  // One tab at a time, or two would each make a first itinerary.
  let listed: Awaited<ReturnType<typeof readList>> | undefined
  const prepare = async () => {
    settings = await signedIn(() => moveIn(userId, settings))
    // The account's choice wins over this browser's.
    if (settings.language) setLang(settings.language)
    listed = await readList()
    const [list, changes] = listed
    const items = changes.reduce(applyToItems, list.itineraries.map(toItem))
    if (await openStarter(items, access)) return void (listed = await readList())
    if (items.length) return
    const first = { id: crypto.randomUUID(), name: null }
    await signedIn(() => sendItinerary(first))
    listed = await readList()
  }
  await (navigator.locks ? navigator.locks.request(`skyhop:start:${userId}`, prepare) : prepare())
  await load(settings, access, undefined, listed)
}

/** Opens the trip to the place they picked on the landing page: a new one, or the one they already got for it. */
async function openStarter(items: Item[], access: Access) {
  const to = keptStarter()
  if (!to) return false
  const name = t(STARTERS[to])
  const had = items.find((i) => i.name === name)
  const own = items.filter((i) => i.role !== "guest")
  if (!had && (own.length >= access.trips || items.length >= LIMITS.itineraries)) {
    // On a plan that keeps one, it takes the place of the one they never used.
    const only = own.length === 1 && !own[0].role && !own[0].readOnly ? await fetchTrip(own[0].id).catch(() => null) : null
    // With no room for another, they get what they had open.
    if (access.trips > 1 || !only || !isBlank(only)) return keepStarter(null), false
    box.add({ method: "DELETE", path: `/itineraries/${only.id}` })
  }
  if (had) box.add({ method: "PATCH", path: "/me/settings", body: { currentItineraryId: had.id } })
  else {
    const { starterTrip } = await import("./starter-trips")
    box.add({ method: "POST", path: "/itineraries", body: { id: crypto.randomUUID(), name, trip: starterTrip(to, getLang()), open: true } })
  }
  keepStarter(null)
  setWelcome(true)
  return true
}

/** Looks again at what their plan allows, after asking Sky or after getting another plan. */
export async function refreshAccess() {
  if (!data?.access.plan && !data?.access.mustConfirm) return
  const me = await getMe().catch(() => null) // offline: next time
  if (!me || !data || me.user.id !== box.userId) return
  const trip = await fetchTrip(data.trip.id).catch(() => null)
  if (!data || (trip && data.trip.id !== trip.id)) return
  const open = trip ? { ...trip, display: data.trip.display } : data.trip
  const swapped = applyTripMaps(open, me.access)
  const moved = me.access.plan !== data.access.plan
  set({ access: me.access, trip: open, ...(swapped && { session: data.session + 1 }) })
  // Which trips can be changed goes by the plan.
  if (moved) void refresh()
}

let refreshing = false
/** Counts how often it was shared or stopped here. */
let roleChanges = 0
/** Catches up with other tabs and devices, unless something here still has to be saved. */
export async function refresh() {
  if (!data || refreshing) return
  if (box.busy) return
  refreshing = true
  try {
    const { id, updatedAt } = data.trip
    const before = roleChanges
    const [list, changes] = await readList()
    // Shared or not shared any more meanwhile: this list may be from before that.
    if (changes.length || data.trip.id !== id || roleChanges !== before) return
    const found = list.itineraries.find((i) => i.id === id)
    if (!found) return await load(data.settings, data.access)
    const fresh = found.updatedAt === updatedAt ? null : await fetchTrip(id)
    if (data.trip.id !== id || roleChanges !== before) return
    // The tab and filters stay as they are here: they may be different on purpose.
    const items = list.itineraries.map(toItem)
    const trip = fresh ? { ...fresh, display: data.trip.display } : data.trip
    const swapped = fresh ? applyTripMaps(trip, data.access) : false
    set({
      library: { currentId: id, items: fresh ? withName(items, fresh) : items },
      ...(fresh && { trip }),
      ...(swapped && { session: data.session + 1 }),
    })
  } catch {
    // Offline: next time.
  } finally {
    refreshing = false
  }
}

/** Shows what others changed in the open itinerary, if anything. False when the server can't be reached. */
export async function catchUp(id: string) {
  // Their own changes go first: catching up would only have to put them back on top.
  if (!data || box.busy || refreshing || data.trip.id !== id) return true
  try {
    const version = await getVersion(id)
    if (data.trip.id !== id) return true
    if (data.trip.updatedAt !== version.updatedAt) {
      await refresh()
      // Someone may have joined or left.
      lookAgain()
    } else if (version.maps && (data.trip.maps !== version.maps || data.trip.ratings !== version.ratings)) {
      // The host's plan changed: the trip itself didn't.
      const trip = { ...data.trip, maps: version.maps, ratings: version.ratings }
      const swapped = applyTripMaps(trip, data.access)
      set({ trip, ...(swapped && { session: data.session + 1 }) })
    }
  } catch (e) {
    if (!(e instanceof ApiRequestError) || (e.status !== 404 && e.status !== 401)) return false
    // Deleted, or they're not in it any more, or logged out: this finds out and says so.
    await refresh()
  }
  return true
}

/** Keeps up while the page is open. Returns how to stop. */
export function follow() {
  const looked = () => {
    if (document.hidden) return
    void refresh()
    // They may have confirmed their address somewhere else.
    if (data?.access.mustConfirm) void refreshAccess()
  }
  const stored = (e: StorageEvent) => {
    if (!data) return
    if (e.key === DROPPED_KEY) void reload()
    if (e.key === CONFIRMED_KEY) void refreshAccess()
    // Someone else logged in, in another tab.
    if (e.key === USER_KEY && e.newValue && e.newValue !== box.userId) location.reload()
  }
  addEventListener("focus", looked)
  document.addEventListener("visibilitychange", looked)
  addEventListener("storage", stored)
  return () => {
    removeEventListener("focus", looked)
    document.removeEventListener("visibilitychange", looked)
    removeEventListener("storage", stored)
  }
}

// ---- Changes ----

let beforeRemoving = () => {}
/** Runs right before a change that can take something away. */
export const onRemoving = (run: () => void) => void (beforeRemoving = run)

/** Shows a change to the open itinerary right away and queues it. `path` starts inside the itinerary. */
export function change(method: Change["method"], path: string, body?: unknown) {
  const { trip } = data!
  const made: Change = { method, path: `/itineraries/${trip.id}${path}`, body }
  if (method === "DELETE" || method === "PUT") beforeRemoving()
  set({ trip: applyChange(trip, made) })
  box.add(made)
}

/** How the open itinerary is left: its tab, filters and folded sections. */
export function setDisplay(display: Partial<Display>) {
  const { trip } = data!
  const made: Change = { method: "PATCH", path: `/itineraries/${trip.id}`, body: { display } }
  set({ trip: applyChange(trip, made) })
  box.later(made)
}

export function saveSettings(patch: z.input<typeof UpdateSettings>) {
  if (!data) return
  set({ settings: { ...data.settings, ...patch } })
  box.later({ method: "PATCH", path: "/me/settings", body: patch })
}

/** Changes the language, here right away and in the account. */
export function chooseLang(language: Lang) {
  setLang(language)
  saveSettings({ language })
}

/** Puts another itinerary on screen. */
function show(trip: FullItinerary, items: Item[]) {
  const { trip: left, session } = data!
  applyTripMaps(trip, data!.access)
  const counted = items.map((i) => (i.id === left.id ? { ...i, placeCount: left.places.length } : i))
  set({ trip, library: { currentId: trip.id, items: counted }, session: session + 1 })
}

/** False if something else was opened in the meantime. */
export async function openItinerary(id: string) {
  const mine = ++turn
  const trip = await fetchTrip(id)
  if (mine !== turn) return false
  box.add({ method: "PATCH", path: "/me/settings", body: { currentItineraryId: id } })
  show(trip, data!.library.items)
  return true
}

/** Joins an itinerary they're invited to, or have a code for, and opens it. */
export async function joinItinerary(id: string, code?: string) {
  await (code ? joinWithCode(code) : acceptInvitation(id))
  box.add({ method: "PATCH", path: "/me/settings", body: { currentItineraryId: id } })
  await load(data!.settings, data!.access, id)
}

/** Invites someone to the open itinerary. It has to be saved first: it may have been made just now. */
export async function inviteTo(whom: Whom) {
  const { id } = data!.trip
  await box.settle(4000)
  await sendInvitation(id, whom)
  becomeGroup(id)
}

/** The code for joining the open itinerary. */
export async function getCode() {
  const { id } = data!.trip
  await box.settle(4000)
  const { code } = await makeCode(id)
  becomeGroup(id)
  return code
}

/** From the first invitation or code on, before anyone joins. */
function becomeGroup(id: string) {
  setRole(id, "host")
  lookAgain()
}

function setRole(id: string, role?: "host") {
  roleChanges++
  const { library } = data!
  set({ library: { ...library, items: library.items.map((i) => (i.id === id ? { ...i, role } : i)) } })
}

/** Makes the open itinerary only theirs again: everyone else is out. */
export async function stopSharing() {
  const { id } = data!.trip
  await removePeople(id)
  setRole(id)
}

/** Opens a new itinerary. A blank one it leaves behind is deleted. */
export function createItinerary(name: string | null) {
  const { trip: left, library } = data!
  // With no room for another, the blank one that's open is the new one.
  if (isFull(library.items) && reusesOpen()) return void (name && renameItinerary(name))
  // One that others are in is theirs too.
  const isShared = library.items.some((i) => i.id === left.id && i.role)
  openNew(name)
  if (isBlank(left) && !isShared) void dropBlank(left.id)
}

/** Looks at the server's copy first: places may have been added to it on another device. */
async function dropBlank(id: string) {
  const trip = await fetchTrip(id).catch(() => null) // offline: it stays
  if (!trip || !isBlank(trip) || data!.library.currentId === id) return
  forget(id)
}

function forget(id: string) {
  const gone: Change = { method: "DELETE", path: `/itineraries/${id}` }
  box.add(gone)
  const { library } = data!
  set({ library: { ...library, items: library.items.filter((i) => i.id !== id) } })
}

function openNew(name: string | null) {
  // Refused now rather than by the server, after places were added to it.
  if (isFull(data!.library.items)) throw new Error(isOnSmallPlan() ? t("Free keeps one itinerary. Get Plus or Premium for more.") : t("You can have up to {n} itineraries.", { n: LIMITS.itineraries }))
  turn++
  const body = { id: crypto.randomUUID(), name: cleanItineraryName(name), open: true }
  box.add({ method: "POST", path: "/itineraries", body })
  show(newItinerary({ ...body, maps: data!.access.maps, ratings: data!.access.ratings }), [...data!.library.items, { id: body.id, name: body.name, placeCount: 0 }])
}

export function renameItinerary(name: string) {
  const clean = cleanItineraryName(name)
  if (!clean) return
  const { library } = data!
  set({ library: { ...library, items: library.items.map((i) => (i.id === library.currentId ? { ...i, name: clean } : i)) } })
  change("PATCH", "", { name: clean })
}

/** Deletes the open itinerary and opens its neighbour, or a fresh one if it was the last. False if something else was opened meanwhile. */
export async function deleteItinerary() {
  const { items, currentId } = data!.library
  const at = items.findIndex((i) => i.id === currentId)
  const next = items[at + 1] ?? items[at - 1]
  if (next) {
    const mine = ++turn
    // First, so that nothing is deleted if the other one can't be opened.
    const trip = await fetchTrip(next.id)
    if (mine !== turn) return false
    show(trip, data!.library.items)
    forget(currentId)
  } else {
    // First, as a plan that keeps one has no room for the new one before that.
    forget(currentId)
    openNew(null)
  }
  return true
}

/** Replaces everything in the open itinerary. */
export function importTrip({ display: { sidebarWidth, ...display }, ...rest }: Itinerary) {
  change("PUT", "/trip", { ...rest, display } satisfies Trip)
  // Not bigger than the server takes; it's made to fit this window when it's used.
  if (sidebarWidth) saveSettings({ sidebarWidth: Math.round(Math.min(4000, Math.max(100, sidebarWidth))) })
  set({ session: data!.session + 1 })
}

export function exportTrip(sidebarWidth: number) {
  count("trip exported")
  const { display, ...rest } = toTrip(data!.trip)
  downloadItinerary({ ...rest, display: { ...display, sidebarWidth } })
}

// ---- Moving in ----
// Before accounts, everything was kept in the browser. The first person to log in here gets it. The originals are only
// ever read, and stay as a backup.

const OLD = {
  trip: "skyhop:v1",
  library: "skyhop:itineraries",
  collapsedCategories: "skyhop:collapsed-categories",
  collapsedDays: "skyhop:collapsed-days",
  // Later these took over from the two above: sections start folded, so it's the open ones that were remembered.
  openCategories: "skyhop:open-categories",
  openDays: "skyhop:open-days",
  sidebarWidth: "skyhop:sidebar-width",
  stayFilters: "skyhop:stay-filters",
  bikes: "skyhop:route-bikes",
  language: "skyhop:language",
  profile: "skyhop:profile",
}
/** Whose account it all went to, once nothing is left to move. */
export const MOVED_KEY = "skyhop:moved"
/** How far it got, if something couldn't be moved yet. */
const MOVING_KEY = "skyhop:moving"

type Moving = { userId: string; done: string[]; failed: string[] }
type OldItem = { id?: unknown; name?: unknown; trip?: unknown; version?: unknown }
type OldTrip = { name: string | null; raw: unknown; isOpen: boolean }

/** Undefined when there's nothing there, null when it can't be read. */
function readOld(key: string): unknown {
  const saved = localStorage.getItem(key)
  if (saved === null) return undefined
  try {
    return JSON.parse(saved)
  } catch {
    return null
  }
}

/** Data from before there was a category for food gets it, in a colour that isn't taken. */
function withEat(raw: unknown, version: unknown) {
  const trip = raw as { categories?: { id: string; name: string; color: string }[] } | null | undefined
  if ((Number(version) || 1) >= 2 || !Array.isArray(trip?.categories)) return raw
  const { categories } = trip
  const eat = FIRST_CATEGORIES[2]
  if (categories.some((c) => c?.id === eat.id || ["places to eat", "restaurants"].includes(String(c?.name).trim().toLowerCase()))) return raw
  const colors = [eat.color, "#10b981", "#ef4444", "#a855f7", "#ec4899", "#14b8a6", "#f97316"]
  const color = colors.find((free) => !categories.some((c) => c?.color === free)) ?? eat.color
  return { ...trip, categories: [...categories, { ...eat, color }] }
}

function oldFolded(sections: unknown, openKey: string, collapsedKey: string) {
  const open = readOld(openKey)
  if (!Array.isArray(open) || !Array.isArray(sections)) return readOld(collapsedKey)
  return sections.map((s: { id?: unknown } | null) => s?.id).filter((id) => !open.includes(id))
}

function oldTrips(): OldTrip[] {
  const library = readOld(OLD.library) as { currentId?: unknown; items?: OldItem[] } | null | undefined
  const open = readOld(OLD.trip) as { version?: unknown; categories?: unknown; days?: unknown } | null | undefined
  const items = Array.isArray(library?.items) ? library.items.filter((i) => typeof i === "object" && i !== null) : []
  const display = {
    collapsedCategories: oldFolded(open?.categories, OLD.openCategories, OLD.collapsedCategories),
    collapsedDays: oldFolded(open?.days, OLD.openDays, OLD.collapsedDays),
  }
  const current = { raw: open && withEat({ ...open, display }, open.version), isOpen: true }

  // What one without a name was called, in any language.
  const named = (name: unknown) => (defaultName(String(name), "My itinerary") === t("My itinerary") ? null : cleanItineraryName(name))
  const trips = items.map((i) => (i.id === library!.currentId ? { ...current, name: named(i.name) } : { raw: withEat(i.trip, i.version), isOpen: false, name: named(i.name) }))
  if (library === null) trips.push({ raw: null, isOpen: false, name: t("Your other itineraries") })
  return trips.some((t) => t.isOpen) ? trips : [...trips, { ...current, name: null }]
}

const looksUntouched = ({ categories, places, days }: Trip) =>
  !places.length && !days.length && (!categories.length || isFirst(categories))

/** The same trip always gets the same id, so sending it again never makes a second one. */
async function stableId(userId: string, position: number, trip: OldTrip) {
  const bytes = new TextEncoder().encode(JSON.stringify([userId, position, trip.name, trip.raw]))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** The photo and name from when the profile was kept here. Whatever their account already has stays. */
async function moveProfile() {
  const old = readOld(OLD.profile) as { name?: unknown; image?: unknown } | null | undefined
  if (!old) return
  const { user } = await getMe()
  const [, type, photo] = /^data:(image\/\w+);base64,([\w+/=]+)$/.exec(String(old.image)) ?? []
  if (photo && !user.image) await uploadAvatar(new Blob([Uint8Array.from(atob(photo), (c) => c.charCodeAt(0))], { type }))
  const name = typeof old.name === "string" ? old.name.trim().slice(0, 100) : ""
  // Apple may give no name; the account is then called after its address.
  if (name && user.name === user.email.split("@")[0].slice(0, 100)) await updateMe({ name })
}

/** Puts what this browser kept into the account, and answers with the settings that came along. */
export async function moveIn(userId: string, settings: Settings): Promise<Settings> {
  if (localStorage.getItem(MOVED_KEY) || !Object.values(OLD).some((key) => localStorage.getItem(key) !== null)) return settings
  const saved = readOld(MOVING_KEY) as Moving | null | undefined
  // Half of it is already in someone else's account, so the rest is theirs too.
  if (saved?.done.length && saved.userId !== userId) return settings
  const moving: Moving = saved?.userId === userId ? saved : { userId, done: [], failed: [] }
  const remember = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value)
    } catch {
      // Full. It's tried again next time, which changes nothing.
    }
  }

  let allMoved = true
  for (const [position, old] of oldTrips().entries()) {
    if (old.raw === undefined && !old.name) continue
    const id = await stableId(userId, position, old)
    if (moving.done.includes(id)) continue
    try {
      if (old.raw === null) throw new Error("Unreadable")
      const trip = toTrip(old.raw ?? { categories: FIRST_CATEGORIES })
      if (!old.name && looksUntouched(trip)) continue
      await sendItinerary({ id, name: old.name, trip, open: old.isOpen })
      moving.done.push(id)
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) throw e
      // Offline stops here; anything else is only about this trip.
      if (e instanceof ApiRequestError && e.status === 0) await getMe()
      allMoved = false
      if (!moving.failed.includes(id)) {
        moving.failed.push(id)
        toast.error(t("Couldn't move “{name}” to your account", { name: nameOr(old.name) }), {
          duration: 15_000,
          description: t("It's still saved in this browser, and we'll try again next time."),
        })
      }
    }
    remember(MOVING_KEY, JSON.stringify(moving))
  }
  if (!moving.done.includes("profile")) {
    try {
      await moveProfile()
      moving.done.push("profile")
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) throw e
      // Not worth stopping for. Tried again next time, unless the server won't have it.
      if (e instanceof ApiRequestError && (e.status === 0 || e.status === 429 || e.status >= 500)) allMoved = false
      else moving.done.push("profile")
    }
    remember(MOVING_KEY, JSON.stringify(moving))
  }
  if (!allMoved) return settings
  remember(MOVED_KEY, userId)
  localStorage.removeItem(MOVING_KEY)

  // What the account already has wins.
  const width = Math.round(Number(readOld(OLD.sidebarWidth)))
  const language = Language.safeParse(localStorage.getItem(OLD.language))
  const filters = StayFilters.safeParse(readOld(OLD.stayFilters))
  const patch = {
    ...(settings.sidebarWidth === null && width >= 100 && width <= 4000 && { sidebarWidth: width }),
    ...(settings.stayFilters === null && filters.success && { stayFilters: filters.data }),
    ...(settings.routeBikes && localStorage.getItem(OLD.bikes) === "off" && { routeBikes: false }),
    ...(settings.language === null && language.success && { language: language.data }),
  }
  if (!Object.keys(patch).length) return settings
  // Only preferences: not worth stopping for.
  return updateSettings(patch).catch(() => settings)
}
