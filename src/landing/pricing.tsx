import { useEffect, useRef, useState } from "react"
import { ArrowRightIcon, CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react"
import { toast } from "sonner"
import { PRICES, TRIP_PASS_DAYS } from "@shared/prices"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { errorText, getConfig } from "@/lib/api"
import { msg, t } from "@/lib/i18n"
import { count } from "@/lib/metrics"
import { cn } from "@/lib/utils"
import { buy, purchaseLink, type Purchase } from "@/lib/purchase"
import { LOGIN } from "./frame"
import { Reveal } from "./parts"

type Billing = "monthly" | "annual"

/** In US dollars. The amounts come from `PRICES`; Polar is what people are charged. */
const PLANS = [
  {
    name: msg("Free"),
    text: msg("Try it out and plan a trip."),
    month: 0,
    year: 0,
    action: msg("Start For Free"),
    included: [
      { title: msg("Plan on the map"), text: msg("Sort places into days and get the best route, on OpenStreetMap.") },
      { title: msg("Save one trip"), text: msg("Come back to it any time, on any device.") },
      { title: msg("Join a friend's trip"), text: msg("Plan together in a trip hosted by someone on Plus or Premium.") },
      { title: msg("One try with Sky, the AI"), text: msg("Ask once. Sky plans up to 3 days from what locals recommend.") },
    ],
  },
  {
    id: "plus" as const,
    name: msg("Plus"),
    text: msg("For your next trip, planned with AI."),
    month: PRICES.plus.month,
    year: PRICES.plus.year,
    action: msg("Get Plus"),
    recommended: true,
    included: [
      { title: msg("Everything in Free"), text: msg("The map, your days and the best routes.") },
      { title: msg("Google Maps, ratings and photos"), text: msg("Find every small place and see what people think of it.") },
      { title: msg("Save up to 100 trips"), text: msg("Come back to them any time, on any device.") },
      { title: msg("Host trips for 5 people"), text: msg("Your guests join for free. Changes and invitations show within 3 seconds.") },
      { title: msg("100 questions for Sky a month"), text: msg("Sky plans up to 7 days at once.") },
    ],
  },
  {
    id: "premium" as const,
    name: msg("Premium"),
    text: msg("For people who are always planning."),
    month: PRICES.premium.month,
    year: PRICES.premium.year,
    action: msg("Get Premium"),
    included: [
      { title: msg("Everything in Plus"), text: msg("Google Maps, saving and Sky's 7-day trips.") },
      { title: msg("Host trips for 10 people"), text: msg("Your guests join for free.") },
      { title: msg("Instant updates"), text: msg("Changes show at once for everyone in a trip you host. Invitations reach you at once.") },
      { title: msg("Unlimited Sky, the AI"), text: msg("Ask as much as you like, within fair use.") },
    ],
  },
]

const dollars = (n: number) => `$${n % 1 ? n.toFixed(2) : n}`

/** Counts once that someone saw the plans: a good part of them, for a second, and not just scrolling past. */
function useSeen() {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    let timer = 0
    const watch = new IntersectionObserver(
      ([{ intersectionRatio }]) => {
        clearTimeout(timer)
        if (intersectionRatio < 0.25) return
        timer = window.setTimeout(() => {
          watch.disconnect()
          count("saw pricing")
        }, 1000)
      },
      { threshold: 0.25 },
    )
    watch.observe(ref.current!)
    return () => {
      clearTimeout(timer)
      watch.disconnect()
    }
  }, [])
  return ref
}

/** The three plans, by the month or by the year. A Trip Pass sits under them only when it can be bought. */
export function Pricing({ className }: { className?: string }) {
  const seen = useSeen()
  const [billing, setBilling] = useState<Billing>("monthly")
  const [opening, setOpening] = useState<string | null>(null)
  const [tripPass, setTripPass] = useState(false)
  useEffect(() => {
    // Back from the payment page can show this one as it was left, still busy.
    const back = (e: PageTransitionEvent) => e.persisted && setOpening(null)
    addEventListener("pageshow", back)
    return () => removeEventListener("pageshow", back)
  }, [])
  useEffect(() => {
    void getConfig().then((c) => setTripPass(c.tripPass), () => {})
  }, [])
  const choose = (wanted: Purchase) => {
    if (opening) return
    setOpening("pass" in wanted ? "trip" : wanted.plan)
    buy(wanted).catch((e: unknown) => {
      setOpening(null)
      toast.error(t("Couldn't open the payment page"), { id: "payment", description: errorText(e) })
    })
  }
  return (
    <section ref={seen} data-part="pricing" className={cn("outline-none", className)}>
      <Tabs value={billing} onValueChange={(v) => setBilling(v as Billing)} className="gap-8">
        <Reveal className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-lg font-semibold tracking-tight">{t("Choose Your Plan")}</h2>
          <TabsList aria-label={t("Billing")} className="rounded-full p-1 group-data-horizontal/tabs:h-10 *:data-[slot=tabs-indicator]:rounded-full">
            <TabsTrigger value="monthly" className="rounded-full px-4">
              {t("Monthly")}
            </TabsTrigger>
            <TabsTrigger value="annual" className="rounded-full pr-2 pl-4">
              {t("Annual")} <Badge variant="secondary">{t("2 months free")}</Badge>
            </TabsTrigger>
          </TabsList>
        </Reveal>
        <TabsContent value={billing} className="grid gap-5 md:grid-cols-3">
          {PLANS.map((plan, i) => (
            <Reveal key={plan.name} delay={i * 0.08} className="h-full">
              <Plan {...plan} billing={billing} opening={opening} onChoose={choose} />
            </Reveal>
          ))}
        </TabsContent>
      </Tabs>
      {tripPass && (
        <Reveal className="mt-5">
          <TripPass opening={opening} onChoose={choose} />
        </Reveal>
      )}
      <p className="mt-5 text-xs text-muted-foreground">
        {t("Unlimited is for one person planning their own trips.")}{" "}
        <a href="/terms#fair-use" className="underline underline-offset-3 hover:text-foreground">
          {t("Fair use")}
        </a>
      </p>
    </section>
  )
}

type PlanProps = (typeof PLANS)[number] & { billing: Billing; /** The plan whose payment page is on its way. */ opening: string | null; onChoose: (wanted: Purchase) => void }

function Plan({ id, name, text, month, year, action, recommended, included, billing, opening, onChoose }: PlanProps) {
  const annual = billing === "annual"
  const wanted = id && ({ plan: id, every: annual ? "year" : "month" } as const)
  const busy = !!id && opening === id
  const pick = (e: React.MouseEvent) => {
    if (opening) return e.preventDefault()
    count("picked a plan", wanted ?? { plan: "free" })
    // A new tab or window opens the link itself.
    if (!wanted || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    onChoose(wanted)
  }
  const soft = recommended ? "text-white/85" : "text-muted-foreground"
  const shown = annual ? Math.round((year * 100) / 12) / 100 : month
  return (
    <article
      className={cn(
        "flex h-full flex-col rounded-3xl p-6 lg:p-7",
        recommended ? "bg-linear-to-b from-[#0070e0] to-[#0059bd] text-white shadow-xl shadow-[#0070e0]/25" : "bg-card text-card-foreground ring-1 ring-foreground/10",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-2xl font-semibold tracking-tight">{t(name)}</h3>
        {recommended && <Badge className="h-6 bg-white px-2.5 text-[#0058b3]">{t("Recommended")}</Badge>}
      </div>
      <p className={cn("mt-2 md:min-h-10", soft)}>{t(text)}</p>
      <p className="mt-6 flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-4xl font-semibold tracking-tighter tabular-nums lg:text-5xl">{dollars(shown)}</span>
        <span className={soft}>{t("/ month")}</span>
      </p>
      <p className={cn("mt-2 text-xs", soft)}>
        {!month ? t("No card needed.") : annual ? t("{price} billed yearly", { price: dollars(year) }) : t("{price} billed monthly", { price: dollars(month) })}
      </p>
      <Button
        size="lg"
        variant={recommended ? "default" : "secondary"}
        className={cn("mt-6 w-full rounded-full", recommended && "bg-white text-[#0058b3] hover:bg-white/90 focus-visible:ring-white/60")}
        nativeButton={false}
        render={<a href={wanted ? purchaseLink(wanted) : LOGIN} onClick={pick} aria-busy={busy} />}
      >
        {t(action)} {busy ? <LoaderCircleIcon role="status" aria-label={t("Opening the payment page…")} className="animate-spin" /> : <ArrowRightIcon />}
      </Button>
      <div className="mt-8">
        <h4 className={cn("text-xs font-medium", soft)}>{t("What's included")}</h4>
        <ul className="mt-4 grid gap-4">
          {included.map((part) => {
            const missing = "missing" in part
            const Icon = missing ? XIcon : CheckIcon
            return (
              <li key={part.title} className="flex gap-3">
                <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", recommended ? "text-white" : missing ? "text-muted-foreground" : "text-primary")} />
                <div className="grid gap-0.5">
                  <strong className="font-medium">{t(part.title)}</strong>
                  <span className={cn("text-[13px]/5", soft)}>{t(part.text)}</span>
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    </article>
  )
}

function TripPass({ opening, onChoose }: { opening: string | null; onChoose: (wanted: Purchase) => void }) {
  const wanted = { pass: "trip" } as const
  const busy = opening === "trip"
  const pick = (e: React.MouseEvent) => {
    if (opening) return e.preventDefault()
    count("picked a plan", { pass: "trip" })
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    onChoose(wanted)
  }
  return (
    <article className="flex flex-col gap-4 rounded-3xl bg-card p-6 text-card-foreground ring-1 ring-foreground/10 sm:flex-row sm:items-center sm:justify-between lg:p-7">
      <div>
        <h3 className="text-2xl font-semibold tracking-tight">{t("Trip Pass")}</h3>
        <p className="mt-2 text-muted-foreground">{t("Plus for {n} days, paid once. For one trip, without a subscription.", { n: TRIP_PASS_DAYS })}</p>
        <p className="mt-4 flex flex-wrap items-baseline gap-x-1.5">
          <span className="text-4xl font-semibold tracking-tighter tabular-nums">{dollars(PRICES.tripPass)}</span>
          <span className="text-muted-foreground">{t("once")}</span>
        </p>
      </div>
      <Button size="lg" variant="secondary" className="w-full rounded-full sm:w-auto" nativeButton={false} render={<a href={purchaseLink(wanted)} onClick={pick} aria-busy={busy} />}>
        {t("Get Trip Pass")} {busy ? <LoaderCircleIcon role="status" aria-label={t("Opening the payment page…")} className="animate-spin" /> : <ArrowRightIcon />}
      </Button>
    </article>
  )
}
