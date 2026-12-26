import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { ApiRequestError, errorText } from "@/lib/api"
import type { SentFile } from "@/lib/chat-files"
import { categoryName, dayName, msg, t, type Message } from "@/lib/i18n"
import { getTrip, refreshAccess } from "@/lib/library"
import { askSky, locate, type FoundSpot } from "@/lib/sky"
import { skyChanges } from "@/lib/sky-changes"
import { deleteChat, lastChat, listChats, loadChat, newChat, priceNow, restoreChat, saveChat, type Chat, type Turn } from "@/lib/sky-chat"
import { watchBudget } from "@/lib/sky-budget"
import { addHotel, startUndo } from "@/lib/sky-edit"
import { count } from "@/lib/metrics"
import { spotPicker } from "@/lib/spot-picker"
import { addToTrip, routeDays, ticked, whole, withPrices, type Building } from "@/lib/sky-trip"
import { TOOL_STEPS, type SkyTools } from "@/lib/sky-tools"
import { holdsGoogle } from "@/lib/osm-places"
import { preparePhoto } from "@/lib/spot-ready"
import { actions, recordSky } from "@/lib/store"
import type { SkyEvent, SkyHotel, Spot } from "@shared/api"
import type { Category, Day, Place } from "@/lib/types"

const STEPS = {
  planning: msg("Looking at your trip…"),
  searching: msg("Searching what locals post…"),
  reading: msg("Reading what they say…"),
  pricing: msg("Checking hotel prices…"),
  changing: msg("Changing your trip…"),
  locating: msg("Finding the places on the map…"),
  days: msg("Planning your days…"),
}

const STOPPED = msg("Stopped before Sky was done.")

/** A hotel comes with all that a spot needs, so it isn't looked up. */
function spotOf(hotel: SkyHotel): FoundSpot {
  const { name, address, lat, lng } = hotel
  const at = { name, address, lat, lng }
  return { ...at, id: crypto.randomUUID(), localName: "", kind: "stay", said: "", mustBook: false, source: null, hotel: { ...hotel, at: Date.now() }, resolve: () => Promise.resolve(at) }
}

const withAdded = (turn: Turn, ids: string[], added: boolean): Turn => ({ ...turn, spots: turn.spots.map((s) => (ids.includes(s.id) ? { ...s, added } : s)) })

/** The chats with Sky about this itinerary. The map shows the spots of one answer at a time: the last, or one that's picked. */
export function useSky(itineraryId: string, tripName: string, places: Place[], days: Day[], categories: Category[], tools: SkyTools, /** The place that's open. */ openPlaceId: string | null) {
  const [chat, setChat] = useState(() => lastChat(itineraryId))
  const { turns } = chat
  const setTurns = (update: (turns: Turn[]) => Turn[]) => setChat((c) => ({ ...c, turns: update(c.turns) }))
  /** What Sky is doing for the last question, until it's done. */
  const [step, setStep] = useState<Message | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pickedTurn, setPickedTurn] = useState<string | null>(null)
  /** What the map should show. Not simply the spots: adding one to the trip shouldn't move the map. */
  const [focus, setFocus] = useState<{ lat: number; lng: number }[] | null>(null)
  const running = useRef<AbortController | null>(null)
  /** Where Sky is putting places, until the last one is in. */
  const [building, setBuilding] = useState<Building | null>(null)
  /** The last thing Sky changed, and the answer that has the button to undo it. An older one can't be undone without what came after it. */
  const [lastChange, setLastChange] = useState<{ turnId: string; undo: () => void } | null>(null)
  /** Working out routes goes on when something else is asked. */
  const routing = useRef({ stop: new AbortController(), now: 0 })
  useEffect(() => {
    const routes = routing.current
    routes.stop = new AbortController()
    return () => {
      running.current?.abort()
      routes.stop.abort()
    }
  }, [])
  const openChatId = useRef(chat.id)
  useEffect(() => {
    openChatId.current = chat.id
  }, [chat.id])
  useEffect(() => {
    if (!step) saveChat(itineraryId, chat)
  }, [itineraryId, chat, step])

  // A question like "which of those is cheapest?" has no spots of its own, so the ones it's about stay.
  const shown = turns.find((turn) => turn.id === pickedTurn) ?? turns.findLast((turn) => turn.spots.length > 0)
  const spots = ((step && !pickedTurn ? turns.at(-1)! : shown)?.spots.filter((s) => !s.added) ?? []).filter((s) => !holdsGoogle(s))

  /** Changes to another chat. One that's still being answered is stopped, and keeps what it has. */
  const change = (next: Chat) => {
    running.current?.abort()
    if (step) saveChat(itineraryId, { ...chat, turns: turns.map((turn, i) => (i === turns.length - 1 ? { ...turn, error: STOPPED } : turn)) })
    setChat(next)
    setStep(null)
    setBuilding(null)
    setFocus(next.turns.findLast((turn) => turn.spots.length > 0)?.spots.filter((s) => !s.added) ?? null)
    setSelectedId(null)
    setPickedTurn(null)
  }

  const setAdded = (ids: string[], added = true) => setTurns((all) => all.map((turn) => withAdded(turn, ids, added)))

  /** After an undo: takes the ticks off spots that aren't in the trip any more, also when another chat is open by now. With `turnId`, all that this answer changed was taken back. */
  const takeBack = (chatId: string, before: Place[], spotIds: string[], turnId?: string) => {
    const now = getTrip().places as Place[]
    const without = (c: Chat): Chat => ({ ...c, turns: ticked(c.turns, before, now, spotIds).map((turn) => (turn.id === turnId ? { ...turn, undone: true } : turn)) })
    if (openChatId.current === chatId) return setChat((c) => (c.id === chatId ? without(c) : c))
    const kept = loadChat(itineraryId, chatId)
    if (kept) restoreChat(itineraryId, without(kept))
  }

  const takeUndo = (undo: ReturnType<typeof startUndo>, chatId: string, spotIds: string[], turnId?: string) => {
    const before = getTrip().places as Place[]
    setLastChange(null)
    if (undo.undo()) takeBack(chatId, before, spotIds, turnId)
    else toast.error(t("Couldn't undo that"))
  }

  /** Works out how to get around, while they can go on with something else. */
  const route = (days: Parameters<typeof routeDays>[0]) => {
    const routes = routing.current
    routes.now++
    // It only fails when another trip was opened.
    void routeDays(days, routes.stop.signal).catch(() => {}).finally(() => routes.now--)
  }

  const ask = async (question: string, files: SentFile[], fileNames: string[]) => {
    running.current?.abort()
    const ctrl = new AbortController()
    running.current = ctrl
    const { signal } = ctrl
    const id = crypto.randomUUID()
    /** Does nothing once another chat was opened. */
    const update = (change: (turn: Turn) => Partial<Turn>) => {
      if (!signal.aborted) setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, ...change(turn) } : turn)))
    }
    const earlier = turns
    setSelectedId(null)
    setPickedTurn(null)
    setFocus(null)
    setBuilding(null)
    setStep(STEPS.planning)
    const turn: Turn = { id, question, files: fileNames, saw: "", sample: false, answer: "", spots: [], missing: [], planned: 0, error: "" }
    setChat((c) => ({ ...c, at: Date.now(), turns: [...c.turns, turn] }))
    const chatId = chat.id
    const here = routing.current.stop.signal
    const undo = startUndo()
    const budgetNow = watchBudget()
    const placesBefore = getTrip().places as Place[]
    /** What went from the chat into the trip. */
    const put: string[] = []
    const found: FoundSpot[] = []
    let area: Parameters<typeof locate>[1] | undefined
    let planned: "trip" | "more" | undefined
    /** They asked for a change, not for something to look at. */
    let told = false
    const picker = spotPicker<Spot>(async (spot) => {
      // As it is by now: this answer may have removed something already.
      const at = await locate(spot, area!, getTrip().places as Place[], signal, !spot.source)
      if (at === "planned") update((turn) => ({ planned: turn.planned + 1 }))
      else if (at === "missing") update((turn) => ({ missing: [...turn.missing, spot.name] }))
      else {
        await preparePhoto(at)
        found.push(at)
        update((turn) => ({ spots: [...turn.spots, at] }))
        return true
      }
      return false
    })
    /** Hotels in the chat and on the map. */
    const showHotels = (hotels: SkyHotel[]) => {
      // Looked at twice for one question, it's still one hotel.
      const spots = hotels.filter((h) => !found.some((s) => s.hotel?.name === h.name && s.hotel.checkIn === h.checkIn && s.hotel.night === h.night)).map(spotOf)
      found.push(...spots)
      update((turn) => ({ spots: [...turn.spots, ...spots] }))
      if (spots.length > 0) setFocus([...found])
    }
    /** It's in the trip now. */
    const tickHotel = (hotel: SkyHotel) => {
      // Looked up by what it is, as each shown hotel has an id of its own.
      const spot = found.find((s) => s.hotel?.name === hotel.name && s.hotel.checkIn === hotel.checkIn)
      if (!spot) return
      put.push(spot.id)
      setAdded([spot.id])
    }
    const changes = skyChanges({
      signal,
      find: async (spot, area) => {
        const at = await locate(spot, area, [], signal)
        return typeof at === "string" ? at : whole(at)
      },
      onStop: (spot) => {
        put.push(spot.id)
        found.push(spot)
        update((turn) => ({ spots: [...turn.spots, { ...spot, added: true }] }))
        setFocus([...found])
      },
      onBuilding: (building) => !signal.aborted && setBuilding(building),
      onPlanned: (plan, placed, lacking) => {
        update((turn) => ({ missing: [...turn.missing, ...lacking] }))
        if (plan.type === "trip") count("Sky planned a trip", { days: plan.days, places: placed, missing: lacking.length })
        else count("Sky added places", { places: placed })
      },
      addNamed: async (add) => {
        await picker.finish()
        signal.throwIfAborted()
        const before = earlier.toReversed().flatMap((turn) => turn.spots)
        const suggested = [...withPrices(found, before), ...before]
        const { spots, names, missing } = await addToTrip(add, suggested, signal)
        put.push(...spots.map((s) => s.id))
        setAdded(spots.map((s) => s.id))
        // Its price counts towards the budget.
        for (const { lat, lng, hotel } of spots.map((s) => ({ ...s, hotel: priceNow(s) }))) {
          const place = hotel && getTrip().places.find((p) => p.lat === lat && p.lng === lng && !p.cost)
          if (place) recordSky()(() => actions.updatePlace(place.id, { cost: { amount: hotel.total, currency: hotel.currency, estimate: false } }))
        }
        // One that couldn't be found on the map is there already.
        update((turn) => ({ missing: [...new Set([...turn.missing, ...missing])] }))
        if (names.length > 0) count("Sky added places", { places: names.length })
      },
      onHotel: ({ hotels }) => tickHotel(hotels[0]),
      isRouting: () => routing.current.now > 0,
    })
    const finishChanges = () => {
      if (changes.days().length > 0) route(changes.days())
      const kept = changes.kept()
      if (kept.length > 0) setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, kept } : turn)))
      const budget = budgetNow()
      if (budget) setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, budget } : turn)))
      // It may have removed what an earlier answer put in.
      const placesNow = getTrip().places as Place[]
      setTurns((all) => ticked(all, placesBefore, placesNow))
      if (!undo.hasChanges()) return
      setLastChange({ turnId: id, undo: () => takeUndo(undo, chatId, put, id) })
    }
    try {
      const trip = { name: tripName, places, days, categories, budget: getTrip().budget }
      let use: Extract<SkyEvent, { type: "use" }> | null = null
      let said = ""
      let saw = ""
      const take = async (event: SkyEvent) => {
        if (["add", "trip", "more", "edit"].includes(event.type)) told = true
        if (event.type === "start") update(() => ({ sample: event.sample }))
        if (event.type === "step") setStep(STEPS[event.step])
        if (event.type === "files") {
          saw = event.text
          update(() => ({ saw }))
        }
        if (event.type === "answer") {
          said += event.text
          update((turn) => ({ answer: turn.answer + event.text }))
        }
        if (event.type === "use") use = event
        if (event.type === "stop") setStep(planned === "trip" ? STEPS.days : STEPS.locating)
        if (event.type === "hotels") showHotels(event.hotels)
        await changes.take(event)
        if (event.type === "trip" && event.wanted) update(() => ({ fewer: { days: event.days, wanted: event.wanted! } }))
        if (event.type === "trip" || event.type === "more") {
          planned = event.type
          setFocus([event.area])
        }
        if (event.type === "spots") {
          // They come one by one. Looking them up doesn't wait for the rest.
          if (!area) setFocus([event.area])
          area = event.area
          event.spots.forEach(picker.add)
        }
      }
      for await (const event of askSky(question, files, earlier, trip, signal, { screen: tools.screen(openPlaceId) })) {
        if (signal.aborted) return
        await take(event)
      }
      for (;;) {
        if (signal.aborted) return
        if (area || planned) setStep(STEPS.locating)
        await changes.settle()
        await picker.finish()
        if (signal.aborted) return
        // What Sky wants the app to do, now that the trip is as Sky thinks it is.
        const { tools: wanted, next } = (use as Extract<SkyEvent, { type: "use" }> | null) ?? { tools: [], next: null }
        use = null
        const results: { tool: string; result: string }[] = []
        for (const tool of wanted) {
          setStep(TOOL_STEPS[tool.tool])
          const { result, hotels, saved } = await tools.run(tool, signal)
          if (hotels) showHotels(hotels)
          if (saved) {
            told = true
            changes.touch(saved.dayIds)
            if (saved.hotel) tickHotel(saved.hotel)
          }
          if (tool.tool !== "show") results.push({ tool: tool.tool, result: JSON.stringify(result).slice(0, 8000) })
        }
        if (!next || signal.aborted) break
        // The same question goes on with what came of it.
        setStep(STEPS.planning)
        const before = said
        const now = getTrip()
        const names = { places: now.places as Place[], days: (now.days as Day[]).map((d) => ({ ...d, name: dayName(d.name) })), categories: (now.categories as Category[]).map((c) => ({ ...c, name: categoryName(c.name) })) }
        for await (const event of askSky(question, [], earlier, { name: now.name ?? "", ...names, budget: now.budget }, signal, { screen: tools.screen(openPlaceId), went: { ...next, files: saw, said: said.slice(-4000), results } })) {
          if (signal.aborted) return
          if (event.type === "answer" && before && said === before) await take({ ...event, text: `\n\n${event.text}` })
          else await take(event)
        }
      }
      if (signal.aborted) return
      if (area) count("Sky showed places", { shown: found.filter((s) => !s.hotel).length })
      if (found.length > 0) setFocus([...found])
      // The one place they asked for: its card is what they'd open next.
      if (!told && put.length === 0 && found.length === 1 && !found[0].source) setSelectedId(found[0].id)
      setStep(null)
    } catch (e) {
      if (signal.aborted) return
      update(() => ({ error: errorText(e), ...(e instanceof ApiRequestError && e.code === "unconfirmed" && { unconfirmed: true }) }))
      setStep(null)
      // What came through before it broke off still goes in.
      await changes.rescue()
    } finally {
      // Not once another trip is open. Also when it was stopped, as what it did until then is there.
      if (!here.aborted) finishChanges()
      void refreshAccess()
    }
  }

  return {
    turns,
    step,
    building,
    ask,
    chatId: chat.id,
    startOver: () => change(newChat()),
    pastChats: () => listChats(itineraryId),
    openChat: (id: string) => {
      const next = id !== chat.id && loadChat(itineraryId, id)
      if (next) change(next)
    },
    deleteChat: (id: string) => {
      if (id === chat.id) change(newChat())
      deleteChat(itineraryId, id)
    },
    focus,
    spots,
    selected: spots.find((s) => s.id === selectedId) ?? null,
    select: (id: string | null) => {
      setSelectedId(id)
      const turn = id && turns.find((turn) => turn.spots.some((s) => s.id === id))
      if (turn) setPickedTurn(turn.id)
    },
    /** The answer that can be undone, once Sky is done. */
    undoable: step ? null : lastChange,
    /** Puts a hotel in the trip for these nights. Gives back whether it did: not while Sky is still busy. */
    addHotel: ({ id, hotel }: FoundSpot, dayIds: string[]) => {
      if (!hotel || step) return false
      const undo = startUndo()
      // The price of another day is only about right.
      const added = addHotel(hotel, { dayIds, replaces: null }, routing.current.stop.signal, !priceNow({ hotel }))
      if (!added) return false
      count("Sky's place added")
      setAdded([id])
      route(added.dayIds.map((id) => ({ id })))
      const turn = turns.find((turn) => turn.spots.some((s) => s.id === id))
      if (turn) setLastChange({ turnId: turn.id, undo: () => takeUndo(undo, chat.id, [id]) })
      return true
    },
    /** Takes a spot off the map, once it's in the trip. */
    markAdded: (id: string) => {
      count("Sky's place added")
      setAdded([id])
    },
  }
}

export type SkyState = ReturnType<typeof useSky>
