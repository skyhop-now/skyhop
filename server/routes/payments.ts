import { eq } from "drizzle-orm"
import { Hono, type Context } from "hono"
import { StartCheckout, type Access, type PageLink } from "../../shared/api.js"
import { subscription } from "../db/schema.js"
import { ApiFailure, body, type Env } from "../http.js"
import { count } from "../metrics.js"
import { accessOf, sellsPlans, sellsTripPass, syncPlan, syncTripPass } from "../plans.js"
import { checkoutPage, checkoutPass, introduce, isFromPolar, portalPage } from "../polar.js"
import { requireUser, sameOrigin } from "../session.js"
import { dailyLimit } from "../usage.js"

/** Each of these asks Polar, which limits how often our server may. */
const limit = dailyLimit("payments", 200, "That's a lot of tries for one day. Try again tomorrow.")
const site = (c: Context) => new URL(c.req.url).origin

export const payments = new Hono<Env>()

/**
 * Polar says that something changed for a customer. Nothing in the message is believed except who it's about: what they
 * have is asked from Polar itself. So a message that comes late, twice or in the wrong order does no harm.
 */
payments.post("/webhook", async (c) => {
  const text = await c.req.text()
  if (!isFromPolar(c.req.raw.headers, text)) throw new ApiFailure("forbidden", "This isn't signed by Polar.")
  const event = JSON.parse(text) as { type?: unknown; data?: { id?: unknown; external_id?: unknown; customer?: { external_id?: unknown } } }
  const { data } = event
  const userId = data?.customer?.external_id ?? data?.external_id
  // An error answers 500 or 503, and Polar sends it again later.
  if (typeof userId === "string" && userId) await syncPlan(c.var.db, userId)
  // A Trip Pass is a one-time order, not a subscription. Polar is asked what the order is now.
  if (typeof event.type === "string" && event.type.startsWith("order.") && typeof data?.id === "string" && data.id) await syncTripPass(c.var.db, data.id)
  return c.json({ received: true }, 202)
})

payments.use("*", sameOrigin, requireUser)

payments.post("/checkout", async (c) => {
  const wanted = await body(c, StartCheckout)
  const { db, user } = c.var
  if (!sellsPlans()) throw new ApiFailure("unavailable", "The plans aren't on sale yet.")
  await limit(db, user.id)
  const ip = c.req.header("X-Vercel-Forwarded-For")?.split(",")[0].trim() ?? ""
  if ("pass" in wanted) {
    if (!sellsTripPass()) throw new ApiFailure("unavailable", "The Trip Pass isn't on sale.")
    await introduce(user)
    const url = await checkoutPass({ who: user, site: site(c), ip })
    count("opened checkout", user.id, c.req.raw.headers, { pass: "trip" })
    return c.json({ url } satisfies PageLink)
  }
  const { plan, every } = wanted
  // Someone who already pays changes that plan, instead of paying for two. Both at once, as they're waiting for the page.
  await Promise.all([syncPlan(db, user.id), introduce(user)])
  const [has] = await db.select({ polarId: subscription.polarId }).from(subscription).where(eq(subscription.userId, user.id))
  const url = has?.polarId ? await portalPage(user.id, site(c)) : await checkoutPage({ plan, every, who: user, site: site(c), ip })
  count("opened checkout", user.id, c.req.raw.headers, { plan, every, changing: !!has?.polarId })
  return c.json({ url } satisfies PageLink)
})

payments.post("/portal", async (c) => {
  const { db, user } = c.var
  await limit(db, user.id)
  return c.json({ url: await portalPage(user.id, site(c)) } satisfies PageLink)
})

/** Looks at once, for someone who just paid or changed something. The message above may take a little longer. */
payments.post("/check", async (c) => {
  const { db, user } = c.var
  await limit(db, user.id)
  await syncPlan(db, user.id)
  return c.json((await accessOf(db, user)) satisfies Access)
})
