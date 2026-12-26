import { useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { CheckIcon, Loader2Icon, PaperclipIcon, SquarePenIcon } from "lucide-react"
import { TRIP_DAYS } from "@shared/api"
import { Button } from "@/components/ui/button"
import type { SkyState } from "@/hooks/use-sky"
import { t, tr, type Message } from "@/lib/i18n"
import { errorText, sendConfirmation } from "@/lib/api"
import { refreshAccess, useAccess } from "@/lib/library"
import { seePlans } from "@/lib/plans"
import { formatReset, withLocalReset } from "@/lib/fair-use"
import { formatPrice } from "@/lib/hotels"
import { priceNow, saysMissing, type Turn } from "@/lib/sky-chat"

/** Scrolled at most this far up still counts as being at the end. */
const NEAR_END = 40

/** Everything asked and answered so far, above the box for writing. */
export function SkyChat({ sky }: { sky: SkyState }) {
  const { turns, step } = sky
  const list = useRef<HTMLDivElement>(null)
  /** Follow what's being written, unless they scrolled up to read. */
  const following = useRef(true)
  const last = turns.at(-1)
  const asked = useRef(last?.id)
  useLayoutEffect(() => {
    if (asked.current !== last?.id) following.current = true
    asked.current = last?.id
    if (following.current && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [last, step])
  // A phone's keyboard takes room away. The end should still show.
  const empty = turns.length === 0
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      if (following.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [empty])

  if (turns.length === 0) return null
  return (
    <section aria-label={t("Conversation with Sky")} className="chat-talk border-b border-border text-sm">
      <div className="flex items-center justify-end gap-2 px-4 pt-2.5 pb-1">
        <h2 className="sr-only">Sky</h2>
        {last?.sample && <span className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">{t("Sample")}</span>}
        <Button variant="ghost" size="sm" className="-mr-2 text-muted-foreground pointer-coarse:h-10" onClick={sky.startOver}>
          <SquarePenIcon />
          {t("New Chat")}
        </Button>
      </div>
      <div
        ref={list}
        role="log"
        tabIndex={0}
        aria-label={t("Messages")}
        className="chat-log grid gap-4 overflow-y-auto overscroll-contain px-4 pt-1 pb-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END
        }}
      >
        {turns.map((turn) => (
          <TurnView key={turn.id} turn={turn} step={turn === last ? step : null} sky={sky} />
        ))}
      </div>
    </section>
  )
}

function TurnView({ turn, step, sky }: { turn: Turn; step: Message | null; sky: SkyState }) {
  const { question, files, answer, spots, missing, planned, error, kept = [], undone, budget, fewer } = turn
  const access = useAccess()
  const isLast = turn === sky.turns.at(-1)
  // Refused until they confirm their address, which they may have done since.
  const isConfirmed = !!turn.unconfirmed && access?.mustConfirm === false
  const waits = !!turn.unconfirmed && !isConfirmed && isLast
  const isUsedUp = !!access?.plan && access.sky?.left === 0 && isLast
  return (
    <div className="grid gap-2">
      <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-muted px-3 py-2">
        <p className="wrap-anywhere whitespace-pre-wrap">{question}</p>
        {files.length > 0 && (
          <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
            <PaperclipIcon className="size-3 shrink-0" />
            <span className="truncate">{files.join(", ")}</span>
          </p>
        )}
      </div>
      {answer && <p className="wrap-anywhere whitespace-pre-wrap">{withLocalReset(answer, access?.fairUse?.resets)}</p>}
      {spots.length > 0 && (
        <ul aria-label={t("Places Sky found")} className="flex flex-wrap gap-1.5">
          {spots.map((s) => {
            const hotel = priceNow(s)
            return (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={s.added}
                  title={s.added ? t("In your trip") : undefined}
                  aria-pressed={s.id === sky.selected?.id}
                  onClick={() => sky.select(s.id)}
                  className="flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs outline-none transition-colors duration-150 enabled:hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:text-muted-foreground aria-pressed:border-foreground pointer-coarse:py-2"
                >
                  {s.added && <CheckIcon className="size-3" />}
                  {s.name}
                  {hotel && (
                    <span className="text-muted-foreground tabular-nums">
                      {formatPrice(hotel.night, hotel.currency)} {t("a night")}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {!step && saysMissing(turn) && <p className="text-xs text-muted-foreground">{t("Couldn't find on the map: {names}", { names: missing.join(", ") })}</p>}
      {!step && kept.length > 0 && <p className="text-xs text-muted-foreground">{t("Not replaced: {names}", { names: kept.join(", ") })}</p>}
      {budget && !undone && <p className="wrap-anywhere">{budget}</p>}
      {fewer && <p className="text-xs text-muted-foreground">{t("You asked for {wanted} days. On Free, Sky plans up to {days} at once, and up to {most} on Plus and Premium.", { ...fewer, most: TRIP_DAYS })}</p>}
      {sky.undoable?.turnId === turn.id && (
        <Button
          variant="outline"
          size="sm"
          className="justify-self-start pointer-coarse:h-10"
          onClick={(e) => {
            // The button goes away, and the keyboard shouldn't be left nowhere.
            e.currentTarget.closest<HTMLElement>("[role=log]")?.focus({ preventScroll: true })
            sky.undoable?.undo()
          }}
        >
          {t("Undo")}
        </Button>
      )}
      {undone && <p className="text-xs text-muted-foreground">{t("Changes undone")}</p>}
      {!step && !error && planned > 0 && spots.length === 0 && missing.length === 0 && <p className="text-xs text-muted-foreground">{t("Everything Sky found is already in your trip.")}</p>}
      <div role="status" className="empty:hidden">
        {step ? (
          <span className="flex items-center gap-2 text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin motion-reduce:animate-none" />
            {t(step)}
          </span>
        ) : (
          error && !isUsedUp && !waits && !isConfirmed && <span className="text-destructive">{tr(error)}</span>
        )}
      </div>
      {!step && waits && <ConfirmFirst text={tr(error)} />}
      {!step && isConfirmed && isLast && <p className="text-xs text-muted-foreground">{t("Your email address is confirmed. Ask Sky again.")}</p>}
      {!step && isUsedUp && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted px-3 py-2">
          <span className="min-w-0 flex-1 basis-48">{error ? tr(error) : t(access.plan === "free" ? "That was your free try with Sky." : "That was this month's last question for Sky.")}</span>
          <Button size="sm" className="pointer-coarse:h-10" onClick={seePlans}>
            {t("See Plans")}
          </Button>
        </div>
      )}
      {!step && isLast && access?.fairUse?.warn && !access.fairUse.capped && (
        <p className="text-xs text-muted-foreground">{t("You've used a lot of Sky this month. That's still within fair use, and it starts again on {date}.", { date: formatReset(access!.fairUse!.resets) })}</p>
      )}
    </div>
  )
}

/** Sky waits for them to confirm their email address. The email went out when they signed up; this sends it again. */
function ConfirmFirst({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle")
  const send = async () => {
    setState("sending")
    try {
      await sendConfirmation()
      setState("sent")
    } catch (e) {
      setState("idle")
      toast.error(errorText(e))
    }
    // Nothing is sent to someone who has confirmed meanwhile.
    void refreshAccess()
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted px-3 py-2">
      <span className="min-w-0 flex-1 basis-48">{text}</span>
      {/* Not disabled: the keyboard's focus would be lost with it. */}
      <Button size="sm" className="pointer-coarse:h-10 aria-disabled:pointer-events-none aria-disabled:opacity-50" aria-disabled={state !== "idle"} onClick={() => state === "idle" && void send()}>
        {state === "sending" && <Loader2Icon className="animate-spin motion-reduce:animate-none" />}
        {state === "sent" && <CheckIcon />}
        {t(state === "sent" ? "Email Sent" : "Send Email Again")}
      </Button>
    </div>
  )
}
