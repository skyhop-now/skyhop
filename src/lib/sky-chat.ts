import type { SkyHotel } from "@shared/api"
import type { FoundSpot } from "./sky"
import { inMyLanguage } from "./google-find"
import { getAccess } from "./library"
import { CHAT_PREFIX as PREFIX, USER_KEY } from "./sync"
import { tabStore } from "./tab-store"

/** The chats with Sky about each itinerary. They're only kept in this browser, until they're deleted or someone logs out. On a plan that doesn't save, until the page is closed. */

/** A hotel, and when its price was found. */
export type DatedHotel = SkyHotel & { at: number }

/** The hotel of a spot while its price still says something, which is only on the day it was found. */
export const priceNow = ({ hotel }: Pick<FoundSpot, "hotel">) => (hotel && new Date(hotel.at).toDateString() === new Date().toDateString() ? hotel : undefined)

/** One question and what came back. */
export type Turn = {
  id: string
  question: string
  /** The names of what was sent along. */
  files: string[]
  /** What Sky saw in them, so it still knows later. */
  saw: string
  sample: boolean
  answer: string
  spots: (FoundSpot & { /** It's in the trip now. */ added?: boolean })[]
  /** Names that couldn't be found on the map. */
  missing: string[]
  /** How many it found that were already in the trip. */
  planned: number
  error: string
  /** Refused until they confirm their email address. */
  unconfirmed?: boolean
  // Chats from before Sky could change a trip have none of these.
  /** Places that were to be replaced, but stayed because the new one couldn't be found. */
  kept?: string[]
  /** Everything it changed in the trip was taken back. */
  undone?: boolean
  /** Where the budget stood after it, if it changed. */
  budget?: string
  /** It planned fewer days than they asked for, as their plan gets no more. */
  fewer?: { days: number; wanted: number }
}

export type Chat = { id: string; /** When something was last asked. */ at: number; turns: Turn[] }

/** Every chat about one itinerary, and which one was open. None is when a new one was started. */
type Saved = { openId: string | null; chats: Chat[] }

/** Whether to say what isn't on the map. For ideas to choose from, that doesn't matter while there are enough. Hotels don't count, as they're always found. */
export function saysMissing({ missing, spots }: Pick<Turn, "missing" | "spots">) {
  const places = spots.filter((s) => !s.hotel)
  return missing.length > 0 && (places.length < 3 || places.every((s) => s.added))
}

const KEEP_TURNS = 60
const KEEP_CHATS = 50
const keyOf = (itineraryId: string) => `${PREFIX}${localStorage.getItem(USER_KEY) ?? ""}:${itineraryId}`

/** Chats about a trip from before their plan ended stay with it. */
const storeOf = (key: string) => (getAccess()?.saves === false && localStorage.getItem(key) === null ? tabStore : localStorage)

export const newChat = (): Chat => ({ id: crypto.randomUUID(), at: Date.now(), turns: [] })

function read(itineraryId: string): Saved {
  try {
    const key = keyOf(itineraryId)
    const saved = JSON.parse(storeOf(key).getItem(key) ?? "null") as Saved | Turn[] | null
    if (!saved) return { openId: null, chats: [] }
    if (!Array.isArray(saved)) return saved
    // There used to be only one chat.
    return saved.length > 0 ? { openId: "first", chats: [{ id: "first", at: Date.now(), turns: saved }] } : { openId: null, chats: [] }
  } catch {
    return { openId: null, chats: [] }
  }
}

function write(itineraryId: string, { openId, chats }: Saved) {
  const key = keyOf(itineraryId)
  const store = storeOf(key)
  let kept = chats.toSorted((a, b) => b.at - a.at).slice(0, KEEP_CHATS)
  if (kept.length === 0) return store.removeItem(key)
  while (kept.length > 0) {
    try {
      return store.setItem(key, JSON.stringify({ openId, chats: kept }))
    } catch {
      // Full: the oldest make room. If even one doesn't fit, it lasts until the page is closed.
      kept = kept.slice(0, -1)
    }
  }
}

const revive = (chat: Chat): Chat => ({
  ...chat,
  turns: chat.turns.map((turn) => ({ ...turn, spots: turn.spots.map((s) => ({ ...s, resolve: () => (s.googlePlaceId ? inMyLanguage(s) : Promise.resolve(s)) })) })),
})

/** The chat that was open last, or a new one. */
export function lastChat(itineraryId: string): Chat {
  const { openId } = read(itineraryId)
  return (openId && loadChat(itineraryId, openId)) || newChat()
}

export function loadChat(itineraryId: string, id: string): Chat | null {
  const chat = read(itineraryId).chats.find((c) => c.id === id)
  return chat ? revive(chat) : null
}

/** Newest first. */
export const listChats = (itineraryId: string) => read(itineraryId).chats.toSorted((a, b) => b.at - a.at)

/** Saves the open chat among the others, which may have changed in another tab. */
export function saveChat(itineraryId: string, chat: Chat) {
  const others = read(itineraryId).chats.filter((c) => c.id !== chat.id)
  const empty = chat.turns.length === 0
  write(itineraryId, { openId: empty ? null : chat.id, chats: empty ? others : [{ ...chat, turns: chat.turns.slice(-KEEP_TURNS) }, ...others] })
}

export function deleteChat(itineraryId: string, id: string) {
  const { openId, chats } = read(itineraryId)
  write(itineraryId, { openId: openId === id ? null : openId, chats: chats.filter((c) => c.id !== id) })
}

/** Puts back one that was deleted, without opening it. */
export function restoreChat(itineraryId: string, chat: Chat) {
  const { openId, chats } = read(itineraryId)
  write(itineraryId, { openId, chats: [chat, ...chats.filter((c) => c.id !== chat.id)] })
}

/** Forgets the chats about one itinerary, or all of them. */
export function forgetChats(itineraryId?: string) {
  if (itineraryId) {
    tabStore.removeItem(keyOf(itineraryId))
    return localStorage.removeItem(keyOf(itineraryId))
  }
  for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key)
}
