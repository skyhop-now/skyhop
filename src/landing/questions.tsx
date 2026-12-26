import { Accordion } from "@base-ui/react/accordion"
import { ArrowUpRightIcon, PlusIcon } from "lucide-react"
import { motion } from "motion/react"
import { lazy, Suspense, useSyncExternalStore } from "react"
import { msg, t } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { Cascade, useStep } from "./parts"

const Globe = lazy(() => import("./globe"))

/** Tailwind's `md`, from where the questions sit beside the title. */
const wide = window.matchMedia("(min-width: 48rem)")
const watchWide = (changed: () => void) => {
  wide.addEventListener("change", changed)
  return () => wide.removeEventListener("change", changed)
}

const QUESTIONS = [
  { ask: msg("Do I have to pay today?"), answer: msg("No. You can start for free, without a card. Plus and Premium are paid plans.") },
  { ask: msg("What can I do for free?"), answer: msg("Plan a trip on the map, save it, join a friend's trip, and try Sky, the AI, once. In a trip hosted by someone on Plus or Premium you get Google Maps too. For more trips, Google Maps on your own trips, more of Sky, or to invite others to your trip, you need Plus or Premium.") },
  { ask: msg("What is Sky?"), answer: msg("Sky is the AI in SkyHop. Tell it what you're after, and it looks through TikTok, Instagram and YouTube for places people recommend. Then it pins them on your map, with a link to each post.") },
  { ask: msg("What's the difference between Plus and Premium?"), answer: msg("Plus gives you 100 questions for Sky a month and trips for 5 people. Premium has no set number of questions, trips for 10 people, and changes that show at once for everyone in your trip.") },
  { ask: msg("What happens when I reach the limit on Plus?"), answer: msg("Sky takes a break until your limit resets. Your trip stays saved, and you can keep planning on the map.") },
  { ask: msg("How does annual billing work?"), answer: msg("You pay once a year, for the price of ten months instead of twelve.") },
  { ask: msg("How do I cancel?"), answer: msg("Open your profile and press Manage Subscription. You keep your plan until the end of the time you paid for.") },
  { ask: msg("Where can I use SkyHop?"), answer: msg("In your browser, on a computer or a phone. An app for Mac is coming soon.") },
]

/** What people ask before they start. Closed answers can still be found with the browser's own search. */
export function Questions({ className }: { className?: string }) {
  const step = useStep()
  // Phones have no room to fill, so they don't download it either.
  const roomy = useSyncExternalStore(watchWide, () => wide.matches)
  return (
    <section data-part="questions" className={cn("outline-none", className)}>
      <Cascade className="grid gap-8 md:grid-cols-[1fr_1.7fr] md:gap-12">
        <div>
          <motion.h2 variants={step} className="text-3xl font-bold tracking-tighter text-balance sm:text-4xl">{t("Frequently Asked Questions")}</motion.h2>
          <motion.a variants={step} href="mailto:support@skyhop.now" className="mt-5 inline-flex items-center gap-1.5 rounded-sm text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50">
            {t("Ask something else")} <ArrowUpRightIcon className="size-4" />
          </motion.a>
          {roomy && (
            <motion.div variants={step} className="mt-8 aspect-square">
              <Suspense>
                <Globe />
              </Suspense>
            </motion.div>
          )}
        </div>
        <Accordion.Root hiddenUntilFound>
          {QUESTIONS.map(({ ask, answer }) => (
            <Accordion.Item key={ask} value={ask} render={<motion.div variants={step} />}>
              <Accordion.Header>
                <Accordion.Trigger className="group flex w-full items-center justify-between gap-4 rounded-sm py-5 text-left font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                  {t(ask)}
                  <PlusIcon className="size-4 shrink-0 text-muted-foreground transition-[rotate] duration-200 ease-out group-data-panel-open:rotate-45 motion-reduce:transition-none" />
                </Accordion.Trigger>
              </Accordion.Header>
              <Accordion.Panel className="h-(--accordion-panel-height) overflow-hidden transition-[height] duration-250 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none">
                <p className="max-w-prose pr-8 pb-5 text-sm/6 text-muted-foreground">{t(answer)}</p>
              </Accordion.Panel>
            </Accordion.Item>
          ))}
        </Accordion.Root>
      </Cascade>
    </section>
  )
}
