import { useLayoutEffect, useRef, useState } from "react"
import { isReadOnly, nameOf, titleOf, type Library } from "@/lib/library"
import { t } from "@/lib/i18n"
import { stillness } from "@/lib/look"

/** The open itinerary's name. Click it to change it: Enter or clicking away saves, Escape doesn't. */
export function ItineraryTitle({ library, isEmpty, onRename }: { library: Library; isEmpty: boolean; onRename: (name: string) => void }) {
  const [editing, setEditing] = useState(false)
  const cancelled = useRef(false)
  /** Done with the keyboard, which goes on from the name. */
  const [byKey, setByKey] = useState(false)
  const title = titleOf(library, isEmpty)
  const name = nameOf(library)
  const invites = title !== name
  const shown = useRef<HTMLElement | null>(null)
  /** How wide it was before the name and the field took turns. */
  const from = useRef<number | null>(null)
  const swap = (next: boolean) => {
    from.current = shown.current?.getBoundingClientRect().width ?? null
    setEditing(next)
  }
  useLayoutEffect(() => {
    const [el, width] = [shown.current, from.current]
    from.current = null
    if (!el || width === null || stillness()) return
    const at = (px: number) => ({ minWidth: `${px}px`, maxWidth: `${px}px` })
    // Its right edge slides, and what's beside it goes along. --ease-drawer
    el.animate([at(width), at(el.getBoundingClientRect().width)], { duration: 250, easing: "cubic-bezier(0.32, 0.72, 0, 1)" })
  }, [editing])

  if (!editing) {
    const locked = isReadOnly(library)
    return (
      <button
        ref={(el) => void (shown.current = el)}
        type="button"
        autoFocus={byKey}
        disabled={locked}
        className="-mx-1 min-w-0 cursor-text touch-manipulation truncate rounded-md px-1 text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:hover:bg-transparent"
        title={locked ? title : `${title}\n${t("Click to rename")}`}
        onClick={() => {
          if (locked) return
          cancelled.current = false
          setByKey(false)
          swap(true)
        }}
      >
        {title}
      </button>
    )
  }
  return (
    <input
      ref={(el) => void (shown.current = el)}
      autoFocus
      aria-label={t("Itinerary Name")}
      maxLength={60}
      defaultValue={invites ? "" : name}
      placeholder={title}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => {
        const next = e.target.value.trim()
        if (!cancelled.current && next && next !== name) onRename(next)
        swap(false)
      }}
      onKeyDown={(e) => {
        // Enter also confirms a word while typing Japanese or Chinese.
        if (e.nativeEvent.isComposing) return
        if (e.key === "Escape") {
          e.stopPropagation() // or the sidebar closes on phones
          cancelled.current = true
        }
        if (e.key !== "Escape" && e.key !== "Enter") return
        e.preventDefault() // or the same key also presses the name, which has the focus by then
        setByKey(true)
        e.currentTarget.blur()
      }}
      // The same size as the title, so nothing moves.
      className="-mx-1 h-7 min-w-0 flex-1 rounded-md bg-background px-1 ring-2 ring-ring/50 outline-none transition-shadow duration-150 starting:ring-transparent placeholder:text-muted-foreground"
    />
  )
}
