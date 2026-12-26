import { Fragment, useState } from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CalendarDaysIcon,
  MinusCircleIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RouteIcon,
  Trash2Icon,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { BookingTag } from "@/components/booking-tag"
import { BuildingRow, POP_IN } from "@/components/building-row"
import { CollapseChevron, CollapsibleContent } from "@/components/collapsible-section"
import { PlaceNotes } from "@/components/place-notes"
import { PlaceMenuItems } from "@/components/place-menu-items"
import { RouteDialog } from "@/components/route-dialog"
import { TravelLegNote } from "@/components/travel-leg"
import { COLLAPSE_TITLE, useCollapsed } from "@/lib/collapsed"
import { distanceKm, formatDayDate, formatDistance } from "@/lib/geo"
import { mealLabel } from "@/lib/meals"
import { MAX_ROUTE_STOPS } from "@/lib/route"
import type { TravelStore } from "@/lib/store"
import type { Category, Day, Place } from "@/lib/types"
import { cn } from "@/lib/utils"
import { count, t } from "@/lib/i18n"

const OPEN_KEY = "skyhop:open-days"

export function DaysView({
  store,
  filter,
  onFilterChange,
  selectedId,
  onSelect,
  onMovePlace,
  onEditNotes,
  onEditDay,
  onDeleteDay,
  buildingDayId,
  readOnly = false,
}: {
  store: TravelStore
  filter: string
  onFilterChange: (dayId: string) => void
  selectedId: string | null
  onSelect: (id: string | null) => void
  onMovePlace: (placeId: string, category: Category) => void
  onEditNotes: (placeId: string) => void
  onEditDay: (d: Day) => void
  onDeleteDay: (d: Day) => void
  /** Sky is putting something on this one. */
  buildingDayId?: string
  readOnly?: boolean
}) {
  const { days } = store
  const { collapsed, toggle } = useCollapsed(OPEN_KEY, days)

  if (days.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-8 text-center text-sm text-muted-foreground">
        <CalendarDaysIcon className="size-6 opacity-60" />
        <p>{t("No days yet. Create a day, then add your saved places to it.")}</p>
      </div>
    )
  }

  const visible = filter === "all" ? days : days.filter((d) => d.id === filter)
  return visible.map((day) => (
    <DayGroup
      key={day.id}
      day={day}
      store={store}
      focused={filter === day.id}
      onFocus={() => onFilterChange(day.id)}
      // A day shown on its own is always open.
      collapsed={filter === "all" && collapsed.includes(day.id)}
      onToggle={filter === "all" ? () => toggle(day.id) : undefined}
      selectedId={selectedId}
      onSelect={onSelect}
      onMovePlace={onMovePlace}
      onEditNotes={onEditNotes}
      onEdit={() => onEditDay(day)}
      onDelete={() => onDeleteDay(day)}
      isBuilding={day.id === buildingDayId}
      readOnly={readOnly}
    />
  ))
}

function DayGroup({
  day,
  store,
  focused,
  onFocus,
  collapsed,
  onToggle,
  selectedId,
  onSelect,
  onMovePlace,
  onEditNotes,
  onEdit,
  onDelete,
  isBuilding,
  readOnly,
}: {
  day: Day
  store: TravelStore
  focused: boolean
  onFocus: () => void
  collapsed: boolean
  /** Collapses or expands the stops. Absent when the day can't be collapsed. */
  onToggle?: () => void
  selectedId: string | null
  onSelect: (id: string | null) => void
  onMovePlace: (placeId: string, category: Category) => void
  onEditNotes: (placeId: string) => void
  onEdit: () => void
  onDelete: () => void
  isBuilding: boolean
  readOnly: boolean
}) {
  const [routing, setRouting] = useState(false)
  const byId = new Map(store.places.map((p) => [p.id, p]))
  const stops = day.placeIds.map((id) => byId.get(id)).filter((p): p is Place => !!p)
  const available = store.places.filter((p) => !day.placeIds.includes(p.id))
  const totalKm = stops.reduce((sum, p, i) => (i === 0 ? 0 : sum + distanceKm(stops[i - 1], p)), 0)

  return (
    <SidebarGroup>
      <SidebarGroupLabel
        render={
          onToggle ? (
            <button type="button" onClick={onToggle} aria-expanded={!collapsed} title={t(collapsed ? "Show Stops" : "Hide Stops")} />
          ) : (
            <div />
          )
        }
        className={cn("h-auto gap-2 py-1 pr-8 text-left", onToggle && COLLAPSE_TITLE, focused && "text-sidebar-foreground")}
      >
        <span className="min-w-0">
          <span className="flex items-center gap-1 text-sm font-semibold text-sidebar-foreground">
            <span className="truncate">{day.name}</span>
            {onToggle && (
              <CollapseChevron collapsed={collapsed} />
            )}
          </span>
          <span className="block truncate font-normal">
            {[formatDayDate(day.date), count(stops.length, "stop"), stops.length > 1 && formatDistance(totalKm)]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
      </SidebarGroupLabel>
      {!readOnly && (
      <DropdownMenu>
        <DropdownMenuTrigger render={<SidebarGroupAction aria-label={t("{name} options", { name: day.name })} />}>
          <MoreHorizontalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem
            disabled={stops.length < 2 || stops.length > MAX_ROUTE_STOPS}
            onClick={() => {
              onFocus()
              setRouting(true)
            }}
          >
            <RouteIcon />
            {t("Find Best Route")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onEdit}>
            <PencilIcon />
            {t("Edit Day")}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2Icon />
            {t("Delete Day")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      )}
      {routing && (
        <RouteDialog
          day={day}
          stops={stops}
          categories={store.categories}
          onClose={() => setRouting(false)}
          onApply={(placeIds, legs) => store.applyRoute(day.id, placeIds, legs)}
        />
      )}

      <CollapsibleContent collapsed={collapsed}>
        <SidebarMenu>
          {stops.map((p, i) => {
            const isSelected = selectedId === p.id
            const category = store.categories.find((c) => c.id === p.categoryId)
            const leg = i > 0 ? formatDistance(distanceKm(stops[i - 1], p)) : null
            const travel = i > 0 && day.legs?.find((l) => l.fromId === stops[i - 1].id && l.toId === p.id)
            return (
              <Fragment key={p.id}>
              {travel && (
                <li className="ml-4 border-l-2 border-dotted border-sidebar-border pl-3">
                  <TravelLegNote from={stops[i - 1]} to={p} leg={travel} date={day.date} />
                </li>
              )}
              <SidebarMenuItem data-poof={`${day.id}:${p.id}`} className={cn(isBuilding && POP_IN)}>
                <SidebarMenuButton
                  isActive={isSelected}
                  onClick={() => {
                    if (!focused) onFocus()
                    onSelect(isSelected ? null : p.id)
                  }}
                  className="h-auto py-1.5"
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[#ea4335] text-[0.625rem] font-bold text-white tabular-nums">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate font-medium">{p.name}</span>
                      {leg && (
                        <span
                          className="ml-auto shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums group-hover/menu-item:hidden"
                          title={t("Straight-line distance from stop {n}", { n: i })}
                        >
                          +{leg}
                        </span>
                      )}
                    </span>
                    {category && (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <span className="size-1.5 shrink-0 rounded-full" style={{ background: category.color }} />
                        <span className="truncate">{[category.name, mealLabel(p, category)].filter(Boolean).join(" · ")}</span>
                      </span>
                    )}
                    <BookingTag booking={p.booking} className="mt-0.5" />
                    {p.notes && <PlaceNotes notes={p.notes} />}
                  </span>
                </SidebarMenuButton>
                {!readOnly && (
                <DropdownMenu>
                  <DropdownMenuTrigger render={<SidebarMenuAction showOnHover aria-label={t("{name} options", { name: p.name })} />}>
                    <MoreHorizontalIcon />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="right" align="start" className="w-52">
                    <DropdownMenuItem disabled={i === 0} onClick={() => store.moveStop(day.id, p.id, -1)}>
                      <ArrowUpIcon />
                      {t("Move Earlier")}
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={i === stops.length - 1} onClick={() => store.moveStop(day.id, p.id, 1)}>
                      <ArrowDownIcon />
                      {t("Move Later")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <PlaceMenuItems place={p} store={store} onMovePlace={onMovePlace} onEditNotes={onEditNotes} />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        if (isSelected) onSelect(null)
                        store.removePlaceFromDay(day.id, p.id)
                      }}
                    >
                      <MinusCircleIcon />
                      {t("Remove")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                )}
              </SidebarMenuItem>
              </Fragment>
            )
          })}
          {isBuilding && <BuildingRow count={stops.length} />}

          {!readOnly && (
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<SidebarMenuButton className="text-muted-foreground" />}
                disabled={store.places.length === 0}
              >
                <PlusIcon />
                <span>{t(store.places.length === 0 ? "Save a place first to add it" : "Add Place")}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-60">
                {available.length === 0 && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">{t("Every saved place is already on this day.")}</div>
                )}
                {store.categories.map((c) => {
                  const options = available.filter((p) => p.categoryId === c.id)
                  if (options.length === 0) return null
                  return (
                    <DropdownMenuGroup key={c.id}>
                      <DropdownMenuLabel className="flex items-center gap-1.5">
                        <span className="size-2 shrink-0 rounded-full" style={{ background: c.color }} />
                        {c.name}
                      </DropdownMenuLabel>
                      {options.map((p) => (
                        <DropdownMenuItem
                          key={p.id}
                          onClick={() => {
                            store.addPlaceToDay(day.id, p.id)
                            if (!focused) onFocus()
                          }}
                        >
                          <span className="truncate">{p.name}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
          )}
        </SidebarMenu>
      </CollapsibleContent>
    </SidebarGroup>
  )
}
