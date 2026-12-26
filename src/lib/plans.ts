import { toast } from "sonner"
import type { Plan } from "@shared/api"
import { msg, t, type Message } from "./i18n"
import { count } from "./metrics"

export const PLAN_NAMES: Record<Plan, Message> = { free: msg("Free"), plus: msg("Plus"), premium: msg("Premium") }

/** Which part to open the landing page at, from another page. Kept here so that the address stays as it is. */
export const PART_KEY = "skyhop:landing-part"

/** Shows the plans, on the landing page. In a new tab, so the trip stays open. */
export function seePlans() {
  count("looked at plans")
  // The new tab gets a copy of what's in sessionStorage.
  sessionStorage.setItem(PART_KEY, "pricing")
  open("/", "_blank")
  sessionStorage.removeItem(PART_KEY)
}

/** For what only the paid plans can do. */
export const sayPaid = () =>
  void toast.info(t("This is a paid feature"), { id: "paid", description: t("Upgrade to Plus or Premium."), action: { label: t("See Plans"), onClick: seePlans } })

/** For another trip on a plan that keeps one. */
export const sayOneTrip = () =>
  void toast.info(t("Free keeps one itinerary"), { id: "paid", description: t("Upgrade to Plus or Premium."), action: { label: t("See Plans"), onClick: seePlans } })
