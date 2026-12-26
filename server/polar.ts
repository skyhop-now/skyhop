import { createHmac, timingSafeEqual } from "node:crypto"
import { ApiFailure } from "./http.js"

// Polar (https://polar.sh) takes the payments. People pay on its own page, so no card ever reaches us. Our id for someone
// is their "external id" there, and its products are found by ours: "plus-month", "plus-year", "premium-month", "premium-year".

const VERSION = "2027-01"
const HOSTS: Record<string, string> = { production: "https://api.polar.sh", sandbox: "https://sandbox-api.polar.sh" }
const NOT_ANSWERING = "Payments aren't available right now. Try again in a few minutes."

/** A setting without the spaces a paste may bring along. */
const setting = (name: string) => process.env[name]?.trim() ?? ""

/** Null when payments aren't set up. */
function connection() {
  const [token, secret] = [setting("POLAR_ACCESS_TOKEN"), setting("POLAR_WEBHOOK_SECRET")]
  const place = setting("POLAR_ENVIRONMENT") || "production"
  if (!token || !secret || !Object.hasOwn(HOSTS, place)) return null
  // Test cards work in the sandbox, so on the live site it would give everyone Premium for nothing.
  if (place === "sandbox" && process.env.VERCEL_ENV === "production") return null
  return { token, secret, host: HOSTS[place] }
}

export const canPay = () => connection() !== null

/** Polar's id for the one-time Trip Pass. Empty: the pass isn't sold, and nothing about it is shown. */
export const tripPassProduct = () => setting("POLAR_TRIP_PASS_PRODUCT")

/** Asks Polar. Null when what's asked for isn't there, or doesn't fit. What it answers is never passed on or logged: it's about a person. */
async function ask<T>(method: string, path: string, body?: object): Promise<T | null> {
  const to = connection()
  if (!to) throw new ApiFailure("unavailable", NOT_ANSWERING)
  let res: Response
  try {
    res = await fetch(`${to.host}/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${to.token}`, "Polar-Version": VERSION, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    if (res.ok) return res.status === 204 ? null : ((await res.json()) as T)
  } catch (e) {
    console.error("polar: no answer.", method, (e as Error).name)
    throw new ApiFailure("unavailable", NOT_ANSWERING)
  }
  if (res.status === 404 || (res.status === 422 && method === "POST")) return null
  console.error("polar: refused.", method, path.split("/")[1], res.status)
  throw new ApiFailure("unavailable", NOT_ANSWERING)
}

const customer = (userId: string) => `/customers/external/${encodeURIComponent(userId)}`

export type Paid = { id: string; plan: "plus" | "premium"; /** Set when they cancelled. */ endsAt: Date | null; renewsAt: Date | null }
type State = { active_subscriptions: { id: string; external_product_id: string | null; current_period_end: string; cancel_at_period_end: boolean; ends_at: string | null }[] }

/** What someone is paying for right now, best first. A renewal that failed doesn't count: Polar tries again and tells them. */
export async function paidBy(userId: string): Promise<Paid | null> {
  const state = await ask<State>("GET", `${customer(userId)}/state`)
  const paid = (state?.active_subscriptions ?? []).flatMap((s): Paid[] => {
    const plan = /^(plus|premium)-(month|year)$/.exec(s.external_product_id ?? "")?.[1] as Paid["plan"] | undefined
    if (!plan) return []
    const ends = s.cancel_at_period_end || s.ends_at !== null
    return [{ id: s.id, plan, endsAt: ends ? new Date(s.ends_at ?? s.current_period_end) : null, renewsAt: ends ? null : new Date(s.current_period_end) }]
  })
  return paid.find((p) => p.plan === "premium") ?? paid[0] ?? null
}

type Checkout = { plan: "plus" | "premium"; every: "month" | "year"; who: { id: string; name: string; email: string }; site: string; ip: string }

/**
 * Makes sure Polar knows them, which has to be done before `checkoutPage`. Otherwise it goes by the email address typed on its page, and if another
 * customer has that one, the plan goes to them and not to who paid.
 */
export async function introduce({ id, name, email }: Checkout["who"]) {
  const known = () => ask<{ id: string }>("GET", customer(id))
  const found = (await known()) ?? (await ask<{ id: string }>("POST", "/customers/", { external_id: id, email, name })) ?? (await known())
  // Polar refuses an address that another customer has, or that it thinks gets no mail.
  if (!found) throw new ApiFailure("conflict", "Payments don't work with this account's email address. Write to support@skyhop.now, and we'll help.")
}

/** The address of a page where they can pay. Its price comes from Polar, never from the browser. */
export async function checkoutPage({ plan, every, who, site, ip }: Checkout) {
  const made = await ask<{ url: string }>("POST", "/checkouts/", {
    external_products: [`${plan}-${every}`],
    external_customer_id: who.id,
    ...(ip && { customer_ip_address: ip }),
    success_url: `${site}/app?paid`,
    return_url: `${site}/app`,
  })
  if (!made) throw new ApiFailure("unavailable", NOT_ANSWERING)
  return made.url
}

/** Polar's page to buy a Trip Pass. Refuses when the product isn't set: then the pass isn't for sale. */
export async function checkoutPass({ who, site, ip }: Omit<Checkout, "plan" | "every">) {
  const product = tripPassProduct()
  if (!product) throw new ApiFailure("unavailable", "The Trip Pass isn't on sale.")
  const made = await ask<{ url: string }>("POST", "/checkouts/", {
    products: [product],
    external_customer_id: who.id,
    ...(ip && { customer_ip_address: ip }),
    success_url: `${site}/app?paid`,
    return_url: `${site}/app`,
  })
  if (!made) throw new ApiFailure("unavailable", NOT_ANSWERING)
  return made.url
}

export type PolarOrder = {
  id: string
  paid: boolean
  status: string
  billing_reason: string
  created_at: string
  product_id: string | null
  subscription_id: string | null
  refunded_amount: number
  customer: { external_id: string | null }
  product: { id: string; is_recurring: boolean } | null
}

/** One order, as Polar has it now. Null when it isn't there. */
export const orderById = (id: string) => ask<PolarOrder>("GET", `/orders/${encodeURIComponent(id)}`)

/** The address of Polar's page for changing plan or card, cancelling, and invoices. It signs them in, so it's never kept. */
export async function portalPage(userId: string, site: string) {
  const made = await ask<{ customer_portal_url: string }>("POST", "/customer-sessions/", { external_customer_id: userId, return_url: `${site}/app?managed` })
  if (!made) throw new ApiFailure("unavailable", NOT_ANSWERING)
  return made.customer_portal_url
}

/** Stops their subscription at once and removes who they are, for when the account goes. */
export const forgetCustomer = (userId: string) => ask("DELETE", `${customer(userId)}?anonymize=true`)

const FIVE_MINUTES = 5 * 60

/** Whether Polar sent this: signed with our secret, and just now. See https://www.standardwebhooks.com */
export function isFromPolar(headers: Headers, body: string, now = Date.now()) {
  const secret = connection()?.secret
  const [id, at, signatures] = ["webhook-id", "webhook-timestamp", "webhook-signature"].map((name) => headers.get(name) ?? "")
  if (!secret || !id || !/^\d+$/.test(at) || Math.abs(now / 1000 - Number(at)) > FIVE_MINUTES) return false
  // Newer secrets are base64 after "whsec_". Polar signs with the whole text of older ones.
  const keys = [Buffer.from(secret.replace(/^whsec_/, ""), "base64"), Buffer.from(secret)].filter((key) => key.length >= 16)
  const right = keys.map((key) => createHmac("sha256", key).update(`${id}.${at}.${body}`).digest())
  return signatures.split(" ").some((signature) => {
    const [version, value = ""] = signature.split(",")
    const given = Buffer.from(value, "base64")
    return version === "v1" && right.some((r) => r.length === given.length && timingSafeEqual(r, given))
  })
}
