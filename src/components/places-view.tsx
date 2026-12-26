import { useState } from "react"
import { toast } from "sonner"
import { ArrowDownIcon, ArrowUpIcon, MapPinnedIcon, MoreHorizontalIcon, PencilIcon, Trash2Icon } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { CollapseChevron, CollapsibleContent } from "@/components/collapsible-section"
import { BookingTag } from "@/components/booking-tag"
import { BuildingRow, POP_IN } from "@/components/building-row"
import { PlaceNotes } from "@/components/place-notes"
import { PlaceMenuItems } from "@/components/place-menu-items"
import { COLLAPSE_TITLE, useCollapsed } from "@/lib/collapsed"
import { distanceKm, formatDistance } from "@/lib/geo"
import { mealLabel } from "@/lib/meals"
import type { Building } from "@/lib/sky-trip"
import type { TravelStore } from "@/lib/store"
import type { Category } from "@/lib/types"
import { cn } from "@/lib/utils"
import { t } from "@/lib/i18n"

const OPEN_KEY = "skyhop:open-categories"

export function PlacesView({
  store,
  filter,
  selectedId,
  onSelect,
  onMovePlace,
  onEditNotes,
  onEditCategory,
  onDeleteCategory,
  building,
  readOnly = false,
}: {
  store: TravelStore
  filter: string
  selectedId: string | null
  onSelect: (id: string | null) => void
  onMovePlace: (placeId: string, category: Category) => void
  onEditNotes: (placeId: string) => void
  onEditCategory: (c: Category) => void
  onDeleteCategory: (c: Category) => void
  building: Building | null
  readOnly?: boolean
}) {
  const { categories, places } = store
  const { collapsed, toggle } = useCollapsed(OPEN_KEY, categories)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  /** Category under the pointer while dragging. */
  const [overId, setOverId] = useState<string | null>(null)
  /** Where it would go: before this place, or after it when it's the last. */
  const [line, setLine] = useState<{ id: string; after: boolean } | null>(null)
  const dragged = places.find((p) => p.id === draggedId) ?? null
  const endDrag = () => {
    setDraggedId(null)
    setOverId(null)
    setLine(null)
  }
  const selected = places.find((p) => p.id === selectedId) ?? null
  const visible = filter === "all" ? categories : categories.filter((c) => c.id === filter)

  if (categories.length === 0 && !building) {
    return <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("Create a category to start saving places.")}</p>
  }

  const sections = visible.map((category) => {
    const isBuilding = building?.categoryId === category.id
    const items = places.filter((p) => p.categoryId === category.id)
    // A category shown on its own is always open.
    const canCollapse = filter === "all"
    const isCollapsed = canCollapse && collapsed.includes(category.id)
    const isHome = dragged?.categoryId === category.id
    const canDrop = dragged !== null && (!isHome || items.length > 1)
    /** Which place the dragged one goes before. Null is the end. */
    const beforeId = () => {
      const i = items.findIndex((p) => p.id === line?.id)
      return i < 0 ? null : (items[line!.after ? i + 1 : i]?.id ?? null)
    }
    return (
      <SidebarGroup
        key={category.id}
        data-category-id={category.id}
        className={cn(
          "rounded-lg outline-2 -outline-offset-4 outline-transparent outline-dotted transition-colors",
          canDrop && !isHome && "outline-foreground/20",
          canDrop && !isHome && overId === category.id && "bg-sidebar-accent outline-foreground/80",
        )}
        onDragOver={(e) => {
          if (readOnly || !canDrop) return
          e.preventDefault() // allows dropping here
          e.dataTransfer.dropEffect = "move"
          if (overId !== category.id) setOverId(category.id)
          const row = (e.target as Element).closest<HTMLElement>("[data-place-id]")
          // Between two places the line stays where it was.
          if (!row) return void (line && !items.some((p) => p.id === line.id) && setLine(null))
          const { top, height } = row.getBoundingClientRect()
          const next = { id: row.dataset.placeId!, after: e.clientY > top + height / 2 }
          if (line?.id !== next.id || line.after !== next.after) setLine(next)
        }}
        onDragLeave={(e) => {
          // Moving between children of the section also fires this; only react to really leaving it.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setOverId((id) => (id === category.id ? null : id))
            setLine(null)
          }
        }}
        onDrop={(e) => {
          if (readOnly || !canDrop || !dragged) return
          e.preventDefault()
          const before = beforeId()
          if (!isHome) {
            onMovePlace(dragged.id, category)
            toast.success(t("Moved “{name}” to {category}", { name: dragged.name, category: category.name }))
          }
          // Dropped on itself, or on the title, it stays where it is.
          if (line && line.id !== dragged.id && !(isHome && before === dragged.id)) store.placeBefore(dragged.id, category.id, before)
          endDrag()
        }}
      >
        <SidebarGroupLabel
          render={
            canCollapse ? (
              <button
                type="button"
                onClick={() => toggle(category.id)}
                aria-expanded={!isCollapsed}
                title={t(isCollapsed ? "Show Places" : "Hide Places")}
              />
            ) : (
              <div />
            )
          }
          className={cn("gap-2 pr-8 text-left", canCollapse && COLLAPSE_TITLE)}
        >
          <span className="size-2 shrink-0 rounded-full" style={{ background: category.color }} />
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate">{category.name}</span>
            {canCollapse && <CollapseChevron collapsed={isCollapsed} />}
          </span>
        </SidebarGroupLabel>
        {!readOnly && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<SidebarGroupAction aria-label={t("{name} options", { name: category.name })} />}>
            <MoreHorizontalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={() => onEditCategory(category)}>
              <PencilIcon />
              {t("Rename / Recolor")}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onClick={() => onDeleteCategory(category)}>
              <Trash2Icon />
              {t("Delete Category")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        )}
        <CollapsibleContent collapsed={isCollapsed}>
          <SidebarMenu>
            {items.length === 0 && !isBuilding && (
              <li className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                <MapPinnedIcon className="size-3.5" />
                {t("Nothing saved yet")}
              </li>
            )}
            {items.map((p, i) => {
              const isSelected = selected?.id === p.id
              const distance = selected && !isSelected ? formatDistance(distanceKm(selected, p)) : null
              return (
                <SidebarMenuItem
                  key={p.id}
                  data-place-id={p.id}
                  data-poof={`places:${p.id}`}
                  draggable={!readOnly && (visible.length > 1 || items.length > 1)}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move"
                    e.dataTransfer.setData("text/plain", p.name)
                    setDraggedId(p.id)
                  }}
                  onDragEnd={endDrag}
                  className={cn(
                    "transition-opacity duration-150",
                    isBuilding && POP_IN,
                    draggedId === p.id && "opacity-50",
                    // Between two rows. The menu item itself is positioned.
                    canDrop && line?.id === p.id && draggedId !== p.id && "before:pointer-events-none before:absolute before:inset-x-2 before:z-10 before:h-0.5 before:rounded-full before:bg-primary",
                    line?.after ? "before:-bottom-px" : "before:-top-px",
                  )}
                >
                  <SidebarMenuButton
                    size="lg"
                    isActive={isSelected}
                    onClick={() => onSelect(isSelected ? null : p.id)}
                    className="h-auto py-2"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate font-medium">{p.name}</span>
                        {mealLabel(p, category) && (
                          <span className="shrink-0 rounded-full border border-sidebar-border px-1.5 text-[0.6875rem] text-muted-foreground">
                            {mealLabel(p, category)}
                          </span>
                        )}
                        {distance && (
                          <span
                            className="ml-auto shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums group-hover/menu-item:hidden"
                            title={t("Straight-line distance from {name}", { name: selected!.name })}
                          >
                            {distance}
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">{p.address}</span>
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
                      {items.length > 1 && (
                        <>
                          <DropdownMenuItem disabled={i === 0} onClick={() => store.placeBefore(p.id, category.id, items[i - 1].id)}>
                            <ArrowUpIcon />
                            {t("Move Up")}
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={i === items.length - 1} onClick={() => store.placeBefore(p.id, category.id, items[i + 2]?.id ?? null)}>
                            <ArrowDownIcon />
                            {t("Move Down")}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>
                      )}
                      <PlaceMenuItems place={p} store={store} onMovePlace={onMovePlace} onEditNotes={onEditNotes} />
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => {
                          if (isSelected) onSelect(null)
                          store.deletePlace(p.id)
                        }}
                      >
                        <Trash2Icon />
                        {t("Delete Place")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  )}
                </SidebarMenuItem>
              )
            })}
            {isBuilding && <BuildingRow count={items.length} />}
          </SidebarMenu>
        </CollapsibleContent>
      </SidebarGroup>
    )
  })
  return (
    <>
      {sections}
      {building?.categoryId === null && (
        <SidebarGroup className={POP_IN}>
          <SidebarGroupLabel className="gap-2">
            <span className="size-2 shrink-0 rounded-full" style={{ background: building.color }} />
            <span className="truncate">{building.name}</span>
          </SidebarGroupLabel>
          <SidebarMenu>
            <BuildingRow count={0} />
          </SidebarMenu>
        </SidebarGroup>
      )}
    </>
  )
}
