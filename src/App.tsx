import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import type { Itineraries } from "@/components/advanced-menu"
import { AppSidebar, type View } from "@/components/app-sidebar"
import { CategoryDialog } from "@/components/category-dialog"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { DayDialog } from "@/components/day-dialog"
import { DayStopsCarousel } from "@/components/day-stops-carousel"
import { CAROUSEL_HEIGHT } from "@/components/map-carousel"
import { APIProvider } from "@vis.gl/react-google-maps"
import { GoogleSearchPanel } from "@/components/google-search-panel"
import { OsmSearchPanel } from "@/components/osm-search-panel"
import { ProfilePage } from "@/components/profile-page"
import { SpotPopup } from "@/components/spot-popup"
import { StayCarousel } from "@/components/stay-carousel"
import { NotesDialog } from "@/components/notes-dialog"
import { MapSidebarTrigger } from "@/components/map-sidebar-trigger"
import { ChatButton } from "@/components/chat-button"
import { LanguageToggle } from "@/components/language-toggle"
import { CLOSE_MS, JoinSky, PART_MS } from "@/components/join-sky"
import { MealDialog } from "@/components/meal-dialog"
import { isFoodCategory } from "@/lib/meals"
import { loadSidebarWidth } from "@/lib/sidebar-width"
import { GOOGLE_MAPS_API_KEY, usesGoogle } from "@/lib/google"
import { reresolveGooglePlaces, shownOnMap, shownPlace } from "@/lib/osm-places"
import { Button } from "@/components/ui/button"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useSidebarArrival } from "@/hooks/use-sidebar-arrival"
import { useSky } from "@/hooks/use-sky"
import { useStay } from "@/hooks/use-stay"
import { nextIsoDate } from "@/lib/geo"
import { placeOnGoogle } from "@/lib/google-find"
import {
  createItinerary,
  deleteItinerary,
  follow,
  getLibrary,
  importTrip,
  isGuest,
  joinItinerary,
  nameOf,
  openItinerary,
  renameItinerary,
  start,
  useData,
} from "@/lib/library"
import { dropInvitation, followInvitations } from "@/lib/invitations"
import { followTrip } from "@/lib/live"
import { followPeople } from "@/lib/presence"
import type { Invitation } from "@shared/api"
import type { FoundSpot } from "@/lib/sky"
import { useDark } from "@/lib/look"
import { useOnProfile } from "@/lib/page"
import { keptPurchase } from "@/lib/purchase"
import { forgetChats } from "@/lib/sky-chat"
import { isWelcome } from "@/lib/starter"
import { skyTools } from "@/lib/sky-tools"
import { nightsOf, type Region, type Stay } from "@/lib/stay"
import { useTravelStore } from "@/lib/store"
import { errorText } from "@/lib/api"
import { CATEGORY_COLORS, type Candidate, type Category, type Day, type Place } from "@/lib/types"
import { categoryName, count, dayName, searchLanguage, t, useLang } from "@/lib/i18n"

// The map is most of the code. Which one depends on the plan, so it's fetched once the account is here, with the planner.
const MapView = lazy(() =>
  usesGoogle() ? import("@/components/google-travel-map").then((m) => ({ default: m.GoogleTravelMap })) : import("@/components/travel-map").then((m) => ({ default: m.TravelMap })),
)

/** Appears together with the map. */
function Mounted({ onMount }: { onMount: () => void }) {
  useEffect(onMount, [onMount])
  return null
}

/** At least this long behind the clouds, to read which itinerary it is. */
const READ_MS = 1400
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

const NO_REGIONS: Region[] = []

type PendingSave = { candidate: Candidate; dayIds: string[]; /** When Sky found it. */ spotId?: string }

/** `revealed` is false while something still covers the app, like the clouds in the Mac app. */
export default function App({ revealed = true }: { revealed?: boolean }) {
  useLang()
  const data = useData()
  const onProfile = useOnProfile()
  const dark = useDark()
  const [failure, setFailure] = useState<Error | null>(null)
  const begin = () => void start().catch(setFailure)
  useEffect(begin, [])
  useEffect(follow, [])
  const isLoaded = data !== null
  const openId = data?.library.currentId
  const isShared = !!data?.library.items.find((i) => i.id === openId)?.role
  useEffect(() => (openId && isShared ? followPeople(openId) : undefined), [openId, isShared])
  useEffect(() => (openId && isShared ? followTrip(openId) : undefined), [openId, isShared])
  useEffect(() => (isLoaded ? followInvitations() : undefined), [isLoaded])

  const [sky, setSky] = useState<{ invite: Invitation; parting: boolean } | null>(null)
  /** Joins behind clouds, which part once the itinerary is there. */
  const join = async (invite: Invitation, run: () => Promise<void>) => {
    setSky({ invite, parting: false })
    // Nothing changes on the screen until they cover it.
    await wait(CLOSE_MS)
    try {
      await Promise.all([run(), wait(READ_MS)])
    } catch (e) {
      toast.error(t("Couldn't join the itinerary"), { description: errorText(e) })
    }
    setSky({ invite, parting: true })
    await wait(PART_MS)
    setSky(null)
  }

  /** Opens another itinerary. `done` says what happened, given its name. */
  const change = async (run: () => Promise<boolean>, done: (name: string) => string) => {
    try {
      if (await run()) toast.success(done(nameOf(getLibrary())))
    } catch (e) {
      toast.error(t("Couldn't open the itinerary"), { description: errorText(e) })
    }
  }

  const planner = data && (
    <Planner
      // Importing or changing itinerary starts the planner over, like a fresh page load.
      key={data.session}
      revealed={revealed}
      itineraries={{
        library: data.library,
        onImport: (itinerary) => {
          importTrip(itinerary)
          toast.success(t("Itinerary imported"))
        },
        onSwitch: (id) => void change(() => openItinerary(id), (name) => t("Opened “{name}”", { name })),
        onCreate: (name) =>
          void change(
            async () => {
              createItinerary(name)
              return true
            },
            () => t("Created “{name}”", { name }),
          ),
        onJoin: (invite, code) =>
          void join(invite, async () => {
            await joinItinerary(invite.id, code)
            dropInvitation(invite.id)
          }),
        onAccept: (invite) =>
          void join(invite, async () => {
            await joinItinerary(invite.id)
            dropInvitation(invite.id)
          }),
        onRename: renameItinerary,
        onDelete: () => {
          const isLast = data.library.items.length === 1
          const { currentId } = data.library
          const left = isGuest(data.library)
          void change(
            async () => {
              const deleted = await deleteItinerary()
              forgetChats(currentId)
              return deleted
            },
            (name) => (left ? t("Opened “{name}”", { name }) : isLast ? t("Itinerary deleted") : t("Deleted. Opened “{name}”", { name })))
        },
      }}
    />
  )
  return (
    <>
      {/* Kept while the profile covers it, so the map and the chat are still there after. */}
      <div className="isolate" inert={(onProfile && !!planner) || (sky !== null && !sky.parting)}>
      {!planner ? (
        <Loading
          failure={failure}
          onRetry={() => {
            setFailure(null)
            begin()
          }}
        />
      ) : usesGoogle() ? (
        // Google Maps can only be loaded in one language per visit, so not before the account has said which.
        <APIProvider apiKey={GOOGLE_MAPS_API_KEY} language={searchLanguage()} libraries={["places", "marker"]}>
          {planner}
        </APIProvider>
      ) : (
        planner
      )}
      </div>
      {data && onProfile && <ProfilePage />}
      {sky && <JoinSky {...sky} />}
      <Toaster theme={dark ? "dark" : "light"} position="bottom-right" />
    </>
  )
}

/** Before the itinerary is here. Usually too short to need words, so they only fade in after a moment. */
function Loading({ failure, onRetry }: { failure: Error | null; onRetry: () => void }) {
  // Back from Google or Apple, on the way to pay.
  const [paying] = useState(() => !!keptPurchase())
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 p-6 text-center text-sm text-muted-foreground">
      <img src="/app-icon.svg" alt="" width={40} height={40} />
      {failure ? (
        <>
          <p role="alert">{errorText(failure)}</p>
          <Button variant="outline" onClick={onRetry}>
            {t("Try Again")}
          </Button>
        </>
      ) : (
        <p role="status" className="transition-opacity delay-500 duration-300 starting:opacity-0">
          {t(paying ? "Opening the payment page…" : "Loading your itinerary…")}
        </p>
      )}
    </main>
  )
}

function Planner({ itineraries, revealed }: { itineraries: Itineraries; revealed: boolean }) {
  const saved = useTravelStore()
  const lang = useLang()
  // Common category names and "Day 1" are shown in the chosen language, whichever one they were saved in.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const categories = useMemo(() => saved.categories.map((c) => ({ ...c, name: categoryName(c.name) })), [saved.categories, lang])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => saved.days.map((d) => ({ ...d, name: dayName(d.name) })), [saved.days, lang])
  const store = { ...saved, categories, days }
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const stay = useStay()
  const [tools] = useState(() => skyTools(stay.tools, setSelectedId))
  const tripName = itineraries.library.items.find((i) => i.id === itineraries.library.currentId)?.name ?? ""
  const sky = useSky(itineraries.library.currentId, tripName, store.places, store.days, store.categories, tools, selectedId)
  // Places found on Google, from before this trip used OpenStreetMap, are looked up there again.
  useEffect(() => {
    if (usesGoogle()) return
    const ctrl = new AbortController()
    void reresolveGooglePlaces(store.places, tripName, store.updatePlace, ctrl.signal)
    return () => ctrl.abort()
  }, [store.places, store.updatePlace, tripName])
  const { view, categoryFilter, dayFilter } = store.display
  const setView = (view: View) => store.setDisplay({ view })
  const setCategoryFilter = (categoryFilter: string) => store.setDisplay({ categoryFilter })
  const setDayFilter = (dayFilter: string) => store.setDisplay({ dayFilter })
  const [candidate, setCandidate] = useState<Candidate | null>(null)
  const [searchKey, setSearchKey] = useState(0)
  /** One of the map's own places that was clicked, once it's known what it is. */
  const [clicked, setClicked] = useState<{ spot: FoundSpot | null } | null>(null)
  // Only one card at a time: whatever else opens closes it.
  if (clicked && (selectedId || sky.selected || stay.stayId || candidate)) setClicked(null)
  // SidebarResizer takes over the width from here; this only sets where it starts.
  const [sidebarStyle] = useState(() => ({ "--sidebar-width": `${loadSidebarWidth()}px` }) as React.CSSProperties)
  const [mapReady, setMapReady] = useState(false)
  const onMapReady = useCallback(() => setMapReady(true), [])
  const sidebar = useSidebarArrival(revealed, mapReady)
  /** On a phone the sidebar would cover the chat that's about to open. */
  const [welcome] = useState(isWelcome)
  /** Place we're asking "which meal?" about. */
  const [mealPlaceId, setMealPlaceId] = useState<string | null>(null)
  const [notesPlaceId, setNotesPlaceId] = useState<string | null>(null)
  const notesPlace = store.places.find((p) => p.id === notesPlaceId)
  const mealPlace = store.places.find((p) => p.id === mealPlaceId)

  // Dialogs remount (via `session`) each time they open, so they start from fresh state.
  const [categoryDialog, setCategoryDialog] = useState<{
    open: boolean
    editing: Category | null
    pending: PendingSave | null
    session: number
  }>({ open: false, editing: null, pending: null, session: 0 })
  const [dayDialog, setDayDialog] = useState<{ open: boolean; editing: Day | null; session: number }>({
    open: false,
    editing: null,
    session: 0,
  })
  const [deletingCategory, setDeletingCategory] = useState<Category | null>(null)
  const [deletingDay, setDeletingDay] = useState<Day | null>(null)

  // Filters can point at something that was just deleted; fall back to "all".
  const activeCategory = store.categories.some((c) => c.id === categoryFilter) ? categoryFilter : "all"
  const activeDay = store.days.find((d) => d.id === dayFilter) ?? null

  // What the map shows depends on the tab: categories in Places, the focused day's route in Days.
  const { mapPlaces, route, stopNumbers, fitKey } = useMemo(() => {
    const visible = shownOnMap(store.places).map(shownPlace)
    if (view === "days" && activeDay) {
      const byId = new Map(visible.map((p) => [p.id, p]))
      const stops = activeDay.placeIds.map((id) => byId.get(id)).filter((p): p is Place => !!p)
      return {
        mapPlaces: stops,
        route: stops,
        stopNumbers: new Map(stops.map((p, i) => [p.id, i + 1])),
        fitKey: `day:${activeDay.id}:${stops.length}`,
      }
    }
    const places =
      view === "places" && activeCategory !== "all"
        ? visible.filter((p) => p.categoryId === activeCategory)
        : visible
    return { mapPlaces: places, route: undefined, stopNumbers: undefined, fitKey: `${view}:${activeCategory}` }
  }, [view, activeDay, activeCategory, store.places])

  const showCarousel = view === "days" && activeDay !== null && mapPlaces.length > 0

  const region = view === "stay" ? stay.region : null

  const unusedColor =
    CATEGORY_COLORS.find((c) => !store.categories.some((cat) => cat.color === c)) ?? CATEGORY_COLORS[0]

  const movePlace = (placeId: string, category: Category) => {
    store.updatePlace(placeId, { categoryId: category.id })
    if (isFoodCategory(category)) setMealPlaceId(placeId)
  }

  const savePlace = (
    c: Candidate,
    categoryId: string,
    dayIds: string[],
    category = store.categories.find((x) => x.id === categoryId),
  ) => {
    const place = store.addPlace(c, categoryId, dayIds)
    setCandidate(null)
    setSearchKey((k) => k + 1)
    // Make sure the new pin is visible on the map.
    if (view === "places" && activeCategory !== "all" && activeCategory !== categoryId) setCategoryFilter("all")
    if (view === "days" && activeDay && !dayIds.includes(activeDay.id)) setDayFilter("all")
    setSelectedId(place.id)
    if (isFoodCategory(category)) setMealPlaceId(place.id)
    const dayNames = store.days.filter((d) => dayIds.includes(d.id)).map((d) => d.name)
    toast.success(t("Saved “{name}”", { name: place.name }), {
      description: [category?.name, ...dayNames].filter(Boolean).join(" · ") || undefined,
    })
  }

  const defaultDayIds = view === "days" && activeDay ? [activeDay.id] : []
  /** The card of a spot Sky found or someone clicked, for saving it like any search result. */
  const spotCard = (spot: FoundSpot) => (
    <SpotPopup
      spot={spot}
      categories={store.categories}
      days={store.days}
      defaultDayIds={defaultDayIds}
      onSave={(place, categoryId, dayIds) => {
        savePlace(place, categoryId, dayIds)
        if (spot === clicked?.spot) return
        sky.markAdded(spot.id)
        sky.select(null)
      }}
      onNewCategory={(candidate, dayIds) =>
        setCategoryDialog((d) => ({ open: true, editing: null, pending: { candidate, dayIds, spotId: spot === clicked?.spot ? undefined : spot.id }, session: d.session + 1 }))
      }
      onAddHotel={() => addHotel(spot)}
      busy={sky.step !== null}
    />
  )

  /** Puts a hotel Sky found on the nights it was found for. */
  const addHotel = (spot: FoundSpot) => {
    const { checkIn, checkOut } = spot.hotel!
    const nights = store.days.filter((d) => d.date >= checkIn && d.date < checkOut)
    if (!sky.addHotel(spot, nights.map((d) => d.id))) return
    sky.select(null)
    toast.success(t("Added “{name}”", { name: spot.name }), { description: nights.map((d) => d.name).join(" · ") || undefined })
  }

  /** Saves a suggested hotel, and adds it to the end of each day that ends there. The map stays where it is. */
  const saveStay = ({ name, address, lat, lng, website }: Stay) => {
    const found: Candidate = { name, address, lat, lng, website }
    const nights = stay.region ? nightsOf(stay.region, store.places, store.days) : []
    const dayIds = nights.map((d) => d.id)
    const category = store.categories.find((c) => c.id === "stays")
    // The built-in "Accommodations" can be deleted; then ask for a category instead.
    if (!category) {
      setCategoryDialog((d) => ({ open: true, editing: null, pending: { candidate: found, dayIds }, session: d.session + 1 }))
      return
    }
    store.addPlace(found, category.id, dayIds)
    toast.success(t("Added “{name}”", { name }), {
      description: [category.name, ...nights.map((d) => d.name)].join(" · "),
    })
  }

  const selectSpot = (id: string) => {
    setSelectedId(null)
    stay.selectStay(null)
    sky.select(id)
  }

  const closeAll = () => {
    setSelectedId(null)
    stay.selectStay(null)
    sky.select(null)
    setClicked(null)
  }

  const clickPlace = async (googlePlaceId: string) => {
    closeAll()
    // Already in the trip, and maybe hidden by a filter: then the card for saving it would add it twice.
    const mine = store.places.find((p) => p.googlePlaceId === googlePlaceId)
    if (mine) {
      if (!mapPlaces.includes(mine)) {
        setCategoryFilter("all")
        setDayFilter("all")
      }
      setSelectedId(mine.id)
      return
    }
    if (candidate) {
      setCandidate(null)
      setSearchKey((k) => k + 1)
    }
    const waiting = { spot: null }
    setClicked(waiting)
    // Unless something else was opened or clicked meanwhile.
    const finish = (next: { spot: FoundSpot } | null) => setClicked((now) => (now === waiting ? next : now))
    try {
      const found = await placeOnGoogle(googlePlaceId)
      finish({ spot: { ...found, id: googlePlaceId, localName: "", kind: "sight", said: "", mustBook: false, source: null, resolve: () => Promise.resolve(found) } })
    } catch (e) {
      console.warn("Google couldn't open a place:", e)
      finish(null)
      toast.error(t("Couldn't open this place"), { id: "clicked" })
    }
  }

  const lastDay = store.days.at(-1)
  const Search = usesGoogle() ? GoogleSearchPanel : OsmSearchPanel

  return (
    <TooltipProvider>
      <SidebarProvider
        style={sidebarStyle}
        open={sidebar.open}
        onOpenChange={sidebar.setOpen}
        className="data-resizing:cursor-col-resize data-resizing:[&_[data-slot=sidebar-container]]:transition-none data-resizing:[&_[data-slot=sidebar-gap]]:transition-none"
      >
        <AppSidebar
          store={store}
          stay={stay}
          onSaveStay={saveStay}
          view={view}
          onViewChange={(v) => {
            setView(v)
            setSelectedId(null)
          }}
          categoryFilter={activeCategory}
          onCategoryFilterChange={(f) => {
            setCategoryFilter(f)
            setSelectedId(null)
          }}
          dayFilter={activeDay?.id ?? "all"}
          onDayFilterChange={(f) => {
            setDayFilter(f)
            setSelectedId(null)
          }}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onMovePlace={movePlace}
          onEditNotes={setNotesPlaceId}
          onNewCategory={() => setCategoryDialog((d) => ({ open: true, editing: null, pending: null, session: d.session + 1 }))}
          onEditCategory={(c) =>
            setCategoryDialog((d) => ({ open: true, editing: c, pending: null, session: d.session + 1 }))
          }
          onDeleteCategory={setDeletingCategory}
          onNewDay={() => setDayDialog((d) => ({ open: true, editing: null, session: d.session + 1 }))}
          onEditDay={(day) => setDayDialog((d) => ({ open: true, editing: day, session: d.session + 1 }))}
          onDeleteDay={setDeletingDay}
          building={sky.building}
          itineraries={itineraries}
        />
        <SidebarInset className="relative min-w-0 isolate h-svh overflow-hidden">
          <Suspense fallback={<div className="size-full bg-muted" />}>
            <Mounted onMount={onMapReady} />
            <MapView
              places={mapPlaces}
              categories={store.categories}
              days={store.days}
              route={route}
              stopNumbers={stopNumbers}
              selectedId={selectedId}
              candidate={candidate}
              fitKey={fitKey}
              sidebarComing={sidebar.arriving}
              bottomInset={showCarousel || region ? CAROUSEL_HEIGHT : 0}
              region={region}
              regions={(view === "stay" && stay.regions) || NO_REGIONS}
              isWide={stay.isWide}
              onSelectRegion={stay.selectRegion}
              stayId={stay.stayId}
              onSelectStay={(id) => {
                setSelectedId(null)
                sky.select(null)
                stay.selectStay(id)
              }}
              onSelect={(id) => {
                closeAll()
                setSelectedId(id)
              }}
              clicked={clicked?.spot ?? null}
              onClickPlace={(id) => void clickPlace(id)}
              spots={sky.spots}
              spot={sky.selected}
              spotFocus={sky.focus}
              onSelectSpot={selectSpot}
              spotCard={spotCard}
            />
          </Suspense>
          {/* A place being added has the map to itself. */}
          {showCarousel && activeDay && !candidate && (
            <DayStopsCarousel
              day={activeDay}
              stops={mapPlaces}
              categories={store.categories}
              selectedId={selectedId}
              onSelect={setSelectedId}
            />
          )}
          {region && !candidate && (
            <StayCarousel
              region={region}
              stay={stay}
              places={store.places}
              category={store.categories.find((c) => c.id === "stays")}
              onSave={saveStay}
            />
          )}
          <ChatButton sky={{ ...sky, select: (id) => (id ? selectSpot(id) : sky.select(null)) }} />
          <div className="pointer-events-none absolute inset-x-0 top-0 z-[1000] p-3">
            <MapSidebarTrigger arriving={sidebar.arriving} first={sidebar.first && !welcome} />
            {/* Before the search box, whose results cover it on phones. */}
            <LanguageToggle className="pointer-events-auto absolute top-3 right-3 max-sm:top-[4.25rem]" />
            <div className="map-search">
              <Search
                key={searchKey}
                categories={store.categories}
                days={store.days}
                defaultDayIds={defaultDayIds}
                candidate={candidate}
                onCandidateChange={setCandidate}
                onSave={savePlace}
                onNewCategory={(pending) => setCategoryDialog((d) => ({ open: true, editing: null, pending, session: d.session + 1 }))}
              />
            </div>
          </div>
        </SidebarInset>
      </SidebarProvider>

      <CategoryDialog
        key={`category-${categoryDialog.session}`}
        open={categoryDialog.open}
        onOpenChange={(open) => setCategoryDialog((d) => ({ ...d, open }))}
        initial={categoryDialog.editing}
        suggestedColor={unusedColor}
        onSubmit={(name, color) => {
          const { editing } = categoryDialog
          if (editing) {
            // Only what they changed: a name may be shown translated, and someone else may have changed the rest meanwhile.
            const patch = { ...(name !== editing.name && { name }), ...(color !== editing.color && { color }) }
            if (Object.keys(patch).length) store.updateCategory(editing.id, patch)
            return
          }
          const created = store.addCategory(name, color)
          const pending = categoryDialog.pending
          if (pending) {
            savePlace(pending.candidate, created.id, pending.dayIds, created)
            if (pending.spotId) {
              sky.markAdded(pending.spotId)
              sky.select(null)
            }
          } else toast.success(t("Created “{name}”", { name }))
        }}
      />

      {notesPlace && (
        <NotesDialog
          key={notesPlace.id}
          place={notesPlace}
          onSave={(notes) => store.updatePlace(notesPlace.id, { notes: notes || undefined })}
          onClose={() => setNotesPlaceId(null)}
        />
      )}

      {mealPlace && (
        <MealDialog
          key={mealPlace.id}
          place={mealPlace}
          onPick={(meal) => store.updatePlace(mealPlace.id, { meal })}
          onClose={() => setMealPlaceId(null)}
        />
      )}

      <DayDialog
        key={`day-${dayDialog.session}`}
        open={dayDialog.open}
        onOpenChange={(open) => setDayDialog((d) => ({ ...d, open }))}
        initial={dayDialog.editing}
        suggestedName={t("Day {n}", { n: store.days.length + 1 })}
        suggestedDate={lastDay ? nextIsoDate(lastDay.date) : ""}
        onSubmit={(name, date) => {
          const { editing } = dayDialog
          if (editing) {
            const patch = { ...(name !== editing.name && { name }), ...(date !== editing.date && { date }) }
            if (Object.keys(patch).length) store.updateDay(editing.id, patch)
            return
          }
          const day = store.addDay(name, date)
          setView("days")
          setDayFilter(day.id)
          setSelectedId(null)
        }}
      />

      <ConfirmDialog
        open={deletingCategory !== null}
        onOpenChange={(open) => !open && setDeletingCategory(null)}
        title={t("Are you sure you want to delete “{name}”?", { name: deletingCategory?.name ?? "" })}
        description={(() => {
          const n = store.places.filter((p) => p.categoryId === deletingCategory?.id).length
          return n > 0 ? t("Its {places} go too. It's permanent!", { places: count(n, "place") }) : t("It's permanent!")
        })()}
        onConfirm={() => {
          if (!deletingCategory) return
          if (store.places.some((p) => p.id === selectedId && p.categoryId === deletingCategory.id)) setSelectedId(null)
          store.deleteCategory(deletingCategory.id)
        }}
      />

      <ConfirmDialog
        open={deletingDay !== null}
        onOpenChange={(open) => !open && setDeletingDay(null)}
        title={t("Are you sure you want to delete “{name}”?", { name: deletingDay?.name ?? "" })}
        description={t("Its places stay saved.")}
        onConfirm={() => deletingDay && store.deleteDay(deletingDay.id)}
      />
    </TooltipProvider>
  )
}
