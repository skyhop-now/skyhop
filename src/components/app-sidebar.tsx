import { useEffect } from "react"
import { BedDoubleIcon, CalendarDaysIcon, MapPinIcon, PlusIcon } from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarSeparator,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { AdvancedMenu, type Itineraries } from "@/components/advanced-menu"
import { InvitationsBanner } from "@/components/invitations-banner"
import { ItinerarySwitcher } from "@/components/itinerary-switcher"
import { ItineraryTitle } from "@/components/itinerary-title"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DaysView } from "@/components/days-view"
import { FilterChip, FilterChips } from "@/components/filter-chip"
import { PlacesView } from "@/components/places-view"
import { StayChips, StayFooter, StayView } from "@/components/stay-view"
import { SidebarResizer } from "@/components/sidebar-resizer"
import { TripPeople } from "@/components/trip-people"
import { ProfileButton } from "@/components/profile-button"
import { StayFilters } from "@/components/stay-filters"
import { focusOther } from "@/components/map-sidebar-trigger"
import type { StayState } from "@/hooks/use-stay"
import type { Stay } from "@/lib/stay"
import type { Building } from "@/lib/sky-trip"
import type { TravelStore } from "@/lib/store"
import type { Category, Day } from "@/lib/types"
import { t } from "@/lib/i18n"
import { isGuest, isReadOnly } from "@/lib/library"
import { seePlans } from "@/lib/plans"

export type View = "places" | "days" | "stay"

/** Beside the button that closes the sidebar, a narrow sidebar only has room for the icons. */
const TAB =
  "min-w-0 gap-1 px-0 text-[0.8125rem] @[15.4rem]:[&_svg:not([class*='size-'])]:size-3.5 @[16.5rem]:px-1 @[16.5rem]:text-sm @[16.5rem]:[&_svg:not([class*='size-'])]:size-4"
const TAB_NAME = "sr-only @[15.4rem]:not-sr-only"

export function AppSidebar({
  store,
  stay,
  onSaveStay,
  view,
  onViewChange,
  categoryFilter,
  onCategoryFilterChange,
  dayFilter,
  onDayFilterChange,
  selectedId,
  onSelect,
  onMovePlace,
  onEditNotes,
  onNewCategory,
  onEditCategory,
  onDeleteCategory,
  onNewDay,
  onEditDay,
  onDeleteDay,
  itineraries,
  building,
}: {
  store: TravelStore
  stay: StayState
  onSaveStay: (stay: Stay) => void
  view: View
  onViewChange: (v: View) => void
  categoryFilter: string
  onCategoryFilterChange: (f: string) => void
  dayFilter: string
  onDayFilterChange: (f: string) => void
  selectedId: string | null
  onSelect: (id: string | null) => void
  onMovePlace: (placeId: string, category: Category) => void
  onEditNotes: (placeId: string) => void
  onNewCategory: () => void
  onEditCategory: (c: Category) => void
  onDeleteCategory: (c: Category) => void
  onNewDay: () => void
  onEditDay: (d: Day) => void
  onDeleteDay: (d: Day) => void
  itineraries: Itineraries
  building: Building | null
}) {
  const { categories, places, days } = store
  // On phones the sidebar covers the map, so step aside once there's something to see there.
  const { isMobile, setOpenMobile, setOpen } = useSidebar()
  // Sky is putting something in it, which is nice to see. On a phone it would cover the chat.
  const isBuilding = building !== null
  useEffect(() => {
    if (isBuilding && !isMobile) setOpen(true)
    // Closing it meanwhile keeps it closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBuilding])
  const showMap = () => isMobile && setOpenMobile(false)
  const select = (id: string | null) => {
    onSelect(id)
    if (id) showMap()
  }
  const stayOnMap: StayState = {
    ...stay,
    selectStay: (id) => {
      onSelect(null)
      stay.selectStay(id)
      if (id) showMap()
    },
  }

  return (
    <Sidebar>
      <SidebarHeader className="@container gap-3 p-3">
        <div className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <a
            href="/"
            aria-label={t("SkyHop home page")}
            title={t("SkyHop home page")}
            draggable={false}
            className="relative shrink-0 rounded-lg outline-none transition-[scale] duration-150 ease-out after:absolute after:-inset-1.5 focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.96] motion-reduce:active:scale-100"
          >
            <img src="/app-icon.svg" alt="" width={28} height={28} draggable={false} />
          </a>
          <ItineraryTitle library={itineraries.library} isEmpty={places.length === 0 && days.length === 0} onRename={itineraries.onRename} />
          <ItinerarySwitcher itineraries={itineraries} placeCount={places.length} />
          <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
            <TripPeople />
            <AdvancedMenu store={store} itineraries={itineraries} />
          </div>
        </div>
        <InvitationsBanner onAccept={itineraries.onAccept} />
        <div className="flex items-center gap-1.5">
          <Tabs className="min-w-0 flex-1" value={view} onValueChange={(v) => onViewChange(v as View)}>
            <TabsList className="w-full pointer-coarse:h-10!">
              <TabsTrigger value="places" className={TAB} title={t("Places")}>
                <MapPinIcon />
                <span className={TAB_NAME}>{t("Places")}</span>
              </TabsTrigger>
              <TabsTrigger value="days" className={TAB} title={t("Days")}>
                <CalendarDaysIcon />
                <span className={TAB_NAME}>{t("Days")}</span>
              </TabsTrigger>
              <TabsTrigger value="stay" className={TAB} title={t("Stays")}>
                <BedDoubleIcon />
                <span className={TAB_NAME}>{t("Stays")}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <SidebarTrigger className="size-8 shrink-0 text-muted-foreground after:inset-x-0 pointer-coarse:size-10" onClick={focusOther} />
        </div>
      </SidebarHeader>

      <SidebarSeparator className="mx-0" />

      {view === "places" ? (
        <FilterChips label={t("Filter By Category")}>
          {categories.map((c) => (
            <FilterChip
              key={c.id}
              active={categoryFilter === c.id}
              onClick={() => onCategoryFilterChange(categoryFilter === c.id ? "all" : c.id)}
              count={places.filter((p) => p.categoryId === c.id).length}
              color={c.color}
            >
              {c.name}
            </FilterChip>
          ))}
        </FilterChips>
      ) : view === "stay" ? (
        <div>
          <StayChips stay={stay} />
          <StayFilters stay={stay} />
        </div>
      ) : (
        days.length > 0 && (
          <FilterChips label={t("Show Day On Map")}>
            {days.map((d) => (
              // Pressing the chosen one again goes back to all days.
              <FilterChip key={d.id} active={dayFilter === d.id} onClick={() => onDayFilterChange(dayFilter === d.id ? "all" : d.id)} count={d.placeIds.length}>
                {d.name}
              </FilterChip>
            ))}
          </FilterChips>
        )
      )}

      <SidebarContent>
        {view === "places" ? (
          <PlacesView
            store={store}
            filter={categoryFilter}
            selectedId={selectedId}
            onSelect={select}
            onMovePlace={onMovePlace}
            onEditNotes={onEditNotes}
            onEditCategory={onEditCategory}
            onDeleteCategory={onDeleteCategory}
            building={building}
          />
        ) : view === "stay" ? (
          <StayView places={places} stay={stayOnMap} onSave={onSaveStay} />
        ) : (
          <DaysView
            store={store}
            filter={dayFilter}
            onFilterChange={onDayFilterChange}
            selectedId={selectedId}
            onSelect={select}
            onMovePlace={onMovePlace}
            onEditNotes={onEditNotes}
            onEditDay={onEditDay}
            onDeleteDay={onDeleteDay}
            buildingDayId={building?.dayId}
          />
        )}
      </SidebarContent>

      <SidebarFooter className="p-3">
        {isReadOnly(itineraries.library) && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl bg-muted px-3 py-2 text-xs">
            <p className="min-w-0 flex-1 basis-32 text-muted-foreground">
              {isGuest(itineraries.library) ? t("This itinerary can't be changed until its host gets Plus or Premium.") : t("Free keeps one itinerary, your oldest. Get Plus or Premium to change this one.")}
            </p>
            {!isGuest(itineraries.library) && (
              <Button size="sm" className="pointer-coarse:h-10" onClick={seePlans}>
                {t("See Plans")}
              </Button>
            )}
          </div>
        )}
        {view === "places" ? (
          <Button variant="outline" className="w-full" onClick={() => onNewCategory()}>
            <PlusIcon />
            {t("New Category")}
          </Button>
        ) : view === "stay" ? (
          <StayFooter places={places} stay={stay} />
        ) : (
          <Button variant="outline" className="w-full" onClick={onNewDay}>
            <PlusIcon />
            {t("New Day")}
          </Button>
        )}
        <ProfileButton />
      </SidebarFooter>
      <SidebarResizer />
    </Sidebar>
  )
}
