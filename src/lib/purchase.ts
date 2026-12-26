import type { Access, StartCheckout } from "@shared/api"
import type { z } from "zod"
import { ApiRequestError, checkPlan, getConfig, getMe, startCheckout } from "./api"
import { thisIs } from "./metrics"

// Someone who picks a plan on the landing page goes straight to Polar's payment page, or logs in first. They come back to the planner.

export type Purchase = z.infer<typeof StartCheckout>

const KEY = "skyhop:purchase"
const tag = (wanted: Purchase) => ("pass" in wanted ? "trip-pass" : `${wanted.plan}-${wanted.every}`)

/** Where a plan's button goes for someone who isn't logged in, or who opens it in a new tab. */
export const purchaseLink = (wanted: Purchase) => `/login?plan=${tag(wanted)}#signup`

export function readPurchase(text: string | null): Purchase | null {
  if (text === "trip-pass") return { pass: "trip" }
  const [, plan, every] = /^(plus|premium)-(month|year)$/.exec(text ?? "") ?? []
  return plan ? ({ plan, every } as Purchase) : null
}
/** Kept in this tab while they log in, which can lead past Google or Apple. */
export const keepPurchase = (to: Purchase | null) => (to ? sessionStorage.setItem(KEY, tag(to)) : sessionStorage.removeItem(KEY))

export const keptPurchase = () => readPurchase(sessionStorage.getItem(KEY))

/** From a plan's button: to the payment page at once, or to log in. Ends as soon as the browser starts to leave. */
export async function buy(wanted: Purchase) {
  try {
    location.assign((await startCheckout(wanted)).url)
  } catch (e) {
    if (!(e instanceof ApiRequestError && e.status === 401)) throw e
    location.assign(purchaseLink(wanted))
  }
}

/** Goes to a page at Polar. Doesn't finish: the browser is leaving. */
export function leaveTo(url: string): Promise<never> {
  // Back would show this page as it was left, still busy.
  addEventListener("pageshow", (e) => e.persisted && location.reload())
  location.assign(url)
  return new Promise(() => {})
}

/** Takes them to pay for the plan they picked, once. Does nothing until plans can be bought. */
export async function goPay() {
  const wanted = keptPurchase()
  if (!wanted) return
  keepPurchase(null)
  // They skip the planner, which would do this. Otherwise what they did before logging in isn't known to be theirs.
  void getMe().then(thisIs, () => {})
  if ((await getConfig()).payments) await leaveTo((await startCheckout(wanted)).url)
}

/** From the login page: to the payment page if they picked a plan, without showing the planner first. */
export async function enterApp() {
  const wanted = keptPurchase()
  // Or going back from the payment page would lead to it again.
  if (wanted) history.replaceState(history.state, "", location.pathname + location.hash)
  // The planner tries once more, and says so if it can't.
  await goPay().catch(() => keepPurchase(wanted))
  location.replace("/app")
}

const TRIES = 8

/** What their plan is now, for someone who comes back from Polar. Null if they don't, or if Polar needs longer. */
export async function planAfterPolar(before: Access): Promise<{ access: Access; isNew: boolean } | "waiting" | null> {
  const params = new URLSearchParams(location.search)
  const paid = params.has("paid")
  if (!paid && !params.has("managed")) return null
  // Only once, not again after a reload.
  history.replaceState(history.state, "", location.pathname + location.hash)
  for (let i = 0; i < TRIES; i++) {
    const access = await checkPlan().catch(() => null)
    // Paying always ends in a plan. Managing one can also end it.
    if (access && (!paid || access.paid || access.passEndsAt)) return { access, isNew: access.plan !== before.plan || (paid && !before.paid && !before.passEndsAt) }
    if (!paid) return null
    await new Promise((done) => setTimeout(done, 1500))
  }
  return "waiting"
}
