import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useHotels } from "@/hooks/use-hotels"
import { countFilters, findHotels, hotelQuery, loadFilters, rankHotels, saveFilters, type StayFilters } from "@/lib/hotels"
import { getTrip } from "@/lib/library"
import { shownOnMap } from "@/lib/osm-places"
import type { StayTools } from "@/lib/sky-tools"
import { suggestRegions, type Region } from "@/lib/stay"
import type { Category, Day, Place } from "@/lib/types"
import { msg, t } from "@/lib/i18n"

type Dates = Record<string, { checkIn: string; checkOut: string }>

/** Suggested areas to stay, kept while the app is open so switching tabs doesn't look them up again. */
export function useStay() {
  const [regions, setRegions] = useState<Region[] | null>(null)
  const [regionId, setRegionId] = useState<string | null>(null)
  /** All areas together on the map, until one is chosen. */
  const [isWide, setWide] = useState(false)
  const [stayId, setStayId] = useState<string | null>(null)
  const [progress, setProgress] = useState<string | null>(null)
  const [filters, setFilters] = useState(loadFilters)
  /** Dates picked by hand for a city, instead of the ones its days have. */
  const [dates, setDates] = useState<Dates>({})
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => running.current?.abort(), [])

  /** What's set by now, for Sky: its answer goes on for longer than one render. */
  const now = useRef({ regions: [] as Region[], open: null as Region | null, filters, dates })

  const changeFilters = (f: StayFilters) => {
    now.current.filters = f
    setFilters(f)
    saveFilters(f)
  }
  const changeDates = (base: string, checkIn: string, checkOut: string) => {
    now.current.dates = { ...now.current.dates, [base]: { checkIn, checkOut } }
    setDates(now.current.dates)
  }
  const open = (id: string) => {
    setWide(false)
    setRegionId(id)
    setStayId(null)
  }

  /** Fails when the map data can't be reached, or once something else is looked for. */
  const look = async (stop?: AbortSignal): Promise<Region[]> => {
    running.current?.abort()
    const ctrl = new AbortController()
    running.current = ctrl
    const signal = stop ? AbortSignal.any([ctrl.signal, stop]) : ctrl.signal
    setStayId(null)
    setProgress(msg("Looking at your places…"))
    try {
      const { places, days, categories } = getTrip()
      let all: Region[] = []
      await suggestRegions(shownOnMap(places as Place[]), days as Day[], categories as Category[], signal, setProgress, (found) => {
        all = found
        now.current.regions = found
        setRegions(found)
        setWide(new Set(found.map((r) => r.base)).size > 1)
        // Show the first area straight away, and keep whichever one is being looked at after that.
        setRegionId((id) => (found.some((r) => r.id === id) ? id : (found[0]?.id ?? null)))
      })
      return all
    } finally {
      // Not when another search took over.
      if (running.current === ctrl) setProgress(null)
    }
  }
  const suggest = async () => {
    const mine = look()
    const ctrl = running.current
    await mine.catch(() => {
      if (!ctrl?.signal.aborted) toast.error(t("Couldn't reach the map data. Try again in a minute."))
    })
  }

  const dated = useMemo(() => regions?.map((r) => ({ ...r, ...dates[r.base] })) ?? null, [regions, dates])
  const { region, status } = useHotels(dated?.find((r) => r.id === regionId) ?? null, filters, countFilters(filters) > 0)
  useEffect(() => {
    now.current.open = region
  }, [region])

  const [tools] = useState(
    (): StayTools => ({
      now: () => ({ ...now.current, regions: now.current.regions.map((r) => ({ ...r, ...now.current.dates[r.base] })) }),
      suggest: look,
      setFilters: changeFilters,
      setDates: (region, checkIn, checkOut) => {
        changeDates(region.base, checkIn, checkOut)
        return { ...region, checkIn, checkOut }
      },
      hotels: async (region, signal) => {
        const { filters } = now.current
        const query = hotelQuery(region, filters)
        return query ? rankHotels(await findHotels(query, signal), region, filters.sort) : null
      },
      open: (id) => (id ? open(id) : setWide(true)),
    }),
  )

  return {
    regions: dated,
    /** The chosen area, with hotels and prices once they're found. */
    region,
    isWide,
    /** How the search for its hotels is going. */
    hotels: status,
    filters,
    setFilters: changeFilters,
    /** For the whole city the chosen area is in. */
    setDates: (checkIn: string, checkOut: string) => region && changeDates(region.base, checkIn, checkOut),
    stayId,
    progress,
    suggest,
    selectRegion: open,
    selectStay: setStayId,
    /** For Sky. */
    tools,
  }
}

export type StayState = ReturnType<typeof useStay>
