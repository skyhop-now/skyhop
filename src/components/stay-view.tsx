import { useState } from "react"
import { BedDoubleIcon, CheckIcon, HouseIcon, Loader2Icon, PlusIcon } from "lucide-react"
import { CollapseChevron, CollapsibleContent } from "@/components/collapsible-section"
import { StaySort } from "@/components/stay-filters"
import { FilterChip, FilterChips, Star } from "@/components/filter-chip"
import { Button } from "@/components/ui/button"
import { SidebarGroup, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import type { StayState } from "@/hooks/use-stay"
import { COLLAPSE_TITLE, useCollapsed } from "@/lib/collapsed"
import { formatDateRange, formatDistance } from "@/lib/geo"
import { destinationsOf, isSaved, kindOf, type Region, type Stay } from "@/lib/stay"
import type { Place } from "@/lib/types"
import { clearFilters, formatPrice } from "@/lib/hotels"
import { cn } from "@/lib/utils"
import { count as counted, t, tr } from "@/lib/i18n"

const OPEN_KEY = "skyhop:open-stays"

/** Areas grouped by the city they're in, in trip order. */
function citiesOf(regions: Region[] | null) {
  const cities: { id: string; name: string; regions: Region[] }[] = []
  for (const r of regions ?? []) {
    const city = cities.find((c) => c.id === r.base)
    if (city) city.regions.push(r)
    else cities.push({ id: r.base, name: r.city || r.name, regions: [r] })
  }
  return cities
}

/** One chip per city, when there's more than one. */
export function StayChips({ stay }: { stay: StayState }) {
  const cities = citiesOf(stay.regions)
  if (cities.length < 2) return null
  return (
    <FilterChips label={t("Show City On Map")}>
      {cities.map((c) => (
        <FilterChip key={c.id} active={stay.region?.base === c.id} onClick={() => stay.selectRegion(c.regions[0].id)} count={c.regions.length}>
          {c.name}
        </FilterChip>
      ))}
    </FilterChips>
  )
}

/** One line of text in the skeleton: a bar as wide as the words, in a line as tall as theirs. */
const Bar = ({ className, small }: { className: string; small?: boolean }) => (
  <span className={cn("flex items-center", small ? "h-4" : "h-5")}>
    <Skeleton className={cn("rounded-full", small ? "h-2 bg-foreground/7" : "h-2.5 bg-foreground/13", className)} />
  </span>
)

const AreaRow = ({ name, headline, open }: { name: string; headline: string; open?: boolean }) => (
  <div className={cn("rounded-md px-2 py-1.5", open && "bg-sidebar-accent")}>
    <div className="flex items-center justify-between">
      <Bar className={name} />
      <Bar small className="w-10" />
    </div>
    <Bar small className={headline} />
  </div>
)

/** The same rows, sizes and spacing as real suggestions with an area open. Still until they're being looked for. */
function AreasSkeleton({ busy }: { busy: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(
        // On a short screen it's cut off, not the message below it.
        "min-h-0 overflow-hidden mask-[linear-gradient(#000_70%,transparent)] motion-reduce:**:data-[slot=skeleton]:animate-none",
        !busy && "**:data-[slot=skeleton]:animate-none",
      )}
    >
      <div className="px-3 pt-3 pb-1">
        <div className="flex h-8 divide-x divide-border rounded-lg border border-border bg-background">
          <div className="flex flex-1 items-center justify-center gap-1.5">
            <Skeleton className="size-3.5 rounded-sm bg-foreground/10" />
            <Bar small className="w-20" />
          </div>
          <div className="flex w-12 items-center justify-center gap-1.5">
            <Skeleton className="size-3.5 rounded-full bg-foreground/10" />
            <Bar small className="w-2" />
          </div>
          <div className="flex w-9 items-center justify-center">
            <Skeleton className="size-3.5 rounded-sm bg-foreground/10" />
          </div>
        </div>
      </div>
      <div className="p-2">
        <div className="px-2 py-1">
          <Bar className="w-16" />
          <Bar small className="w-32" />
        </div>
        <AreaRow open name="w-24" headline="w-28" />
        <div className="px-2 pt-1.5">
          <Bar small className="w-44" />
          <Bar small className="w-36" />
        </div>
        <div className="flex min-h-8 items-center justify-between px-2 pt-1">
          <Bar small className="w-12 bg-foreground/13" />
          <Bar small className="w-16" />
        </div>
        {["w-28", "w-32", "w-24"].map((name) => (
          <div key={name} className="flex items-center gap-2.5 py-1.5 pr-1.5 pl-2">
            <span className="relative size-10 shrink-0">
              <Skeleton className="size-full bg-foreground/10" />
              <span className="absolute -top-1 -left-1 size-4 rounded-full bg-sidebar p-0.5">
                <Skeleton className="size-full rounded-full bg-foreground/20" />
              </span>
            </span>
            <div className="min-w-0 flex-1">
              <Bar className={name} />
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1">
                  <Skeleton className="size-2.5 rounded-full bg-foreground/10" />
                  <Bar small className="w-14" />
                </span>
                <Bar className="w-8" />
              </div>
            </div>
            <div className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-background text-foreground/20">
              <PlusIcon className="size-4" />
            </div>
          </div>
        ))}
        <div className="pt-3">
          <AreaRow name="w-16" headline="w-24" />
          <AreaRow name="w-28" headline="w-32" />
        </div>
      </div>
    </div>
  )
}

/** Suggested areas to stay in and why; the map highlights the chosen one. */
export function StayView({ places, stay, onSave, readOnly = false }: { places: Place[]; stay: StayState; onSave: (stay: Stay) => void; readOnly?: boolean }) {
  const cities = citiesOf(stay.regions)
  const { collapsed, toggle } = useCollapsed(OPEN_KEY, cities)
  const count = destinationsOf(places).length

  if (cities.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <AreasSkeleton busy={stay.progress !== null} />
        {/* While looking, the moving skeleton says enough; only screen readers get words. */}
        <div className={stay.progress !== null ? "sr-only" : "flex shrink-0 flex-col items-center gap-2 px-6 pt-2 pb-4 text-center text-sm text-muted-foreground"}>
          <BedDoubleIcon className="size-6 opacity-60" />
          <p role="status">
            {stay.progress !== null
              ? tr(stay.progress)
              : count === 0
                ? t("Save places to visit and eat first. The best area to stay depends on where you're going.")
                : stay.regions
                  ? t("No area with enough places to stay was found near your places.")
                  : t("Find the best area to stay.")}
          </p>
        </div>
      </div>
    )
  }

  return cities.map((city) => {
    const isCollapsed = collapsed.includes(city.id)
    const { checkIn, checkOut } = city.regions[0]
    return (
      <SidebarGroup key={city.id}>
        <SidebarGroupLabel
          render={
            <button type="button" onClick={() => toggle(city.id)} aria-expanded={!isCollapsed} title={t(isCollapsed ? "Show Areas" : "Hide Areas")} />
          }
          className={cn("h-auto gap-2 py-1 text-left", COLLAPSE_TITLE)}
        >
          <span className="min-w-0">
            <span className="flex items-center gap-1 text-sm font-semibold text-sidebar-foreground">
              <span className="truncate">{city.name}</span>
              <CollapseChevron collapsed={isCollapsed} />
            </span>
            <span className="block truncate font-normal">
              {[checkIn && checkOut && formatDateRange(checkIn, checkOut), counted(city.regions.length, "area")]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </SidebarGroupLabel>
        <CollapsibleContent collapsed={isCollapsed}>
          <SidebarMenu>
            {city.regions.map((r) => {
              const isSelected = r.id === stay.region?.id
              return (
                <SidebarMenuItem key={r.id}>
                  <SidebarMenuButton
                    isActive={isSelected}
                    aria-expanded={isSelected}
                    onClick={() => (isSelected ? stay.selectStay(null) : stay.selectRegion(r.id))}
                    className="h-auto py-1.5"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate font-medium">{r.name}</span>
                        <span
                          className="ml-auto shrink-0 text-[0.6875rem] font-normal text-muted-foreground tabular-nums"
                          title={t("Estimated average trip to your places in this city")}
                        >
                          ~{t("{n} min", { n: r.minutes })}
                        </span>
                      </span>
                      <span className="block truncate text-xs font-normal text-muted-foreground">{t(r.headline)}</span>
                    </span>
                  </SidebarMenuButton>
                  {isSelected && stay.region && <AreaStays key={r.id} stay={stay} region={stay.region} places={places} onSave={onSave} readOnly={readOnly} />}
                </SidebarMenuItem>
              )
            })}
          </SidebarMenu>
        </CollapsibleContent>
      </SidebarGroup>
    )
  })
}

/** Rows shown before "Show more". */
const FEW = 5

/** Why the chosen area is a good base, and the places to stay in it. Numbers match the pins on the map. */
function AreaStays({ stay, region, places, onSave, readOnly = false }: { stay: StayState; region: Region; places: Place[]; onSave: (stay: Stay) => void; readOnly?: boolean }) {
  const [all, setAll] = useState(false)
  const { hotels, filters, stayId } = stay
  const { stays } = region
  const priced = stays.some((s) => s.deals?.length)
  // The first search in an area has nothing to keep showing.
  const waiting = hotels === "loading" && !priced
  const chosen = stays.findIndex((s) => s.id === stayId)
  const shown = all || chosen >= FEW ? stays : stays.slice(0, FEW)
  const more = stays.length - shown.length
  return (
    <div className="pt-1.5 pb-3 transition-opacity duration-150 ease-out starting:opacity-0">
      {/* The first reason is the travel time, already on the row above. */}
      {region.reasons.slice(1, 3).map((reason, i) => (
        <p key={i} className="px-2 text-xs leading-relaxed text-muted-foreground">
          {reason()}
        </p>
      ))}
      <div className="flex min-h-8 items-center justify-between gap-2 px-2 pt-1">
        <HotelStatus stay={stay} />
        {priced && <StaySort stay={stay} />}
      </div>
      {waiting ? (
        <div className="grid gap-1" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-2.5 p-2">
              <Skeleton className="size-10 shrink-0" />
              <div className="grid flex-1 gap-1.5">
                <Skeleton className="h-3 w-4/5" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <SidebarMenu className={cn("transition-opacity duration-150", hotels === "loading" && "opacity-50")}>
          {shown.map((s, i) => (
            <SidebarMenuItem key={s.id}>
              <SidebarMenuButton isActive={s.id === stayId} onClick={() => stay.selectStay(s.id === stayId ? null : s.id)} className="h-auto gap-2.5 py-1.5 pr-11!">
                <StayThumb stay={s} index={i} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{s.name}</span>
                  <span className="flex items-baseline gap-2 text-xs font-normal text-muted-foreground tabular-nums">
                    <span className="truncate">
                      {s.rating && <Star />}
                      {[s.rating ? ` ${s.rating.toFixed(1)}` : !priced && kindOf(s), formatDistance(s.km)].filter(Boolean).join(" · ")}
                    </span>
                    {s.deals?.[0] && (
                      <span className="ml-auto shrink-0 text-sm font-semibold text-foreground">{formatPrice(s.deals[0].night, filters.currency)}</span>
                    )}
                  </span>
                </span>
              </SidebarMenuButton>
              {!readOnly && <AddStay stay={s} saved={isSaved(s, places)} onSave={onSave} />}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      )}
      {!waiting && more > 0 && (
        <Button size="sm" variant="ghost" className="w-full text-muted-foreground pointer-coarse:h-9" onClick={() => setAll(true)}>
          {t("Show {n} more", { n: more })}
        </Button>
      )}
    </div>
  )
}

function AddStay({ stay, saved, onSave }: { stay: Stay; saved: boolean; onSave: (stay: Stay) => void }) {
  return (
    <button
      type="button"
      // Not `disabled`, which would drop the keyboard's place in the list.
      aria-disabled={saved}
      aria-label={t(saved ? "{name} is in your itinerary" : "Add {name} to your itinerary", { name: stay.name })}
      title={t(saved ? "In your itinerary" : "Add To Itinerary")}
      onClick={() => !saved && onSave(stay)}
      className={cn(
        "absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-full border outline-none transition-[color,background-color,border-color,scale] duration-150 after:absolute after:-inset-1.5 focus-visible:ring-3 focus-visible:ring-ring/50 [&_svg]:size-4",
        saved
          ? "cursor-default border-transparent bg-[#1a73e8] text-white"
          : "border-border bg-background text-foreground hover:bg-muted active:scale-[0.94] motion-reduce:active:scale-100",
      )}
    >
      {saved ? <CheckIcon /> : <PlusIcon />}
    </button>
  )
}

function StayThumb({ stay, index }: { stay: Stay; index: number }) {
  const [broken, setBroken] = useState(false)
  return (
    <span className="relative size-10 shrink-0">
      <span className="flex size-full items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground">
        {stay.photo && !broken ? (
          <img src={stay.photo} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="size-full object-cover" />
        ) : (
          <BedDoubleIcon />
        )}
      </span>
      <span className="absolute -top-1 -left-1 flex size-4 items-center justify-center rounded-full bg-[#1a73e8] text-[0.5625rem] font-bold text-white ring-2 ring-sidebar tabular-nums">
        {index + 1}
      </span>
    </span>
  )
}

/** How the chosen area's hotel search went. */
function HotelStatus({ stay }: { stay: StayState }) {
  const { hotels, region, filters, setFilters } = stay
  const count = region?.stays.length ?? 0
  const text = {
    idle: "",
    dates: t("Add dates to see prices"),
    loading: t("Finding prices…"),
    failed: t("Couldn't get prices just now"),
    unlisted: t("No prices listed here"),
    empty: t("Nothing matches your filters"),
    ready: counted(count, "stay"),
  }[hotels]
  return (
    <>
      <span role="status" className="text-xs font-medium">
        {text}
      </span>
      {hotels === "empty" && (
        <Button size="xs" variant="outline" onClick={() => setFilters(clearFilters(filters))}>
          {t("Clear")}
        </Button>
      )}
    </>
  )
}

export function StayFooter({ places, stay }: { places: Place[]; stay: StayState }) {
  const { regions, progress, suggest } = stay
  const busy = progress !== null
  return (
    <Button
      className="w-full border-neutral-200 bg-white text-neutral-900 hover:bg-neutral-100"
      disabled={busy || destinationsOf(places).length === 0}
      onClick={suggest}
    >
      {busy ? <Loader2Icon className="animate-spin" /> : <HouseIcon />}
      {t(regions && !busy ? "Suggest Again" : "Suggest Where To Stay")}
    </Button>
  )
}
