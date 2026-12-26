import { loadedGoogle } from "@/lib/google"
import { t, useLang } from "@/lib/i18n"
import { chooseLang } from "@/lib/library"
import { cn } from "@/lib/utils"

const LABELS = [
  { id: "en", text: "EN" },
  { id: "zh", text: "中文" },
  { id: "es", text: "ES" },
] as const

/** Shows the app's language. A click moves on to the next: English, Traditional Chinese, Spanish. One label melts into the other. */
export function LanguageToggle({ className }: { className?: string }) {
  const lang = useLang()
  return (
    <button
      type="button"
      aria-label={t("Switch to Chinese")}
      title={t("Switch to Chinese")}
      onClick={() => {
        chooseLang(LABELS[(LABELS.findIndex((l) => l.id === lang) + 1) % LABELS.length].id)
        // Google Maps can only be loaded in one language per visit.
        if (loadedGoogle()) location.reload()
      }}
      className={cn(
        "grid size-12 place-items-center rounded-xl border border-border bg-background text-sm font-semibold shadow-md outline-none transition-[background-color,scale] duration-150 ease-out hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.96] motion-reduce:active:scale-100 max-sm:w-10",
        className,
      )}
    >
      {LABELS.map(({ id, text }) => (
        <span
          key={id}
          aria-hidden
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,scale,filter] duration-250 ease-out motion-reduce:transition-opacity",
            id !== lang && "scale-50 opacity-0 blur-[3px] motion-reduce:scale-100 motion-reduce:blur-none",
          )}
        >
          {text}
        </span>
      ))}
    </button>
  )
}
