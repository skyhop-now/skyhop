import { eq } from "drizzle-orm"
import { createMiddleware } from "hono/factory"
import type { Tx } from "./db/client.js"
import { user } from "./db/schema.js"
import { ApiFailure, type Env } from "./http.js"

/** Only for people who are logged in. Routes read them from `c.var.user`. */
export const requireUser = createMiddleware<Env>(async (c, next) => {
  const { headers, response } = await c.var.auth.api.getSession({ headers: c.req.raw.headers, returnHeaders: true })
  if (!response) throw new ApiFailure("unauthorized", "Log in to continue.")
  const { id, name, email, image } = response.user
  c.set("user", { id, name, email, image: image ?? null })
  await next()
  // Using the app keeps someone logged in: the cookie is renewed along with the session.
  for (const cookie of headers.getSetCookie()) c.res.headers.append("Set-Cookie", cookie)
})

/** Sets `c.var.user` when a session is there, and goes on either way. For looking at an invite before signing up. */
export const optionalUser = createMiddleware<Env>(async (c, next) => {
  const { headers, response } = await c.var.auth.api.getSession({ headers: c.req.raw.headers, returnHeaders: true })
  if (response) {
    const { id, name, email, image } = response.user
    c.set("user", { id, name, email, image: image ?? null })
  }
  await next()
  if (response) for (const cookie of headers.getSetCookie()) c.res.headers.append("Set-Cookie", cookie)
})

/**
 * Makes someone's changes to their itineraries wait for each other, so limits hold and the open one is always one
 * that's left. Take it before any other lock: always in the same order, two changes can't block each other for good.
 */
export async function lockUser(tx: Tx, userId: string) {
  const [found] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update")
  if (!found) throw new ApiFailure("unauthorized", "Log in to continue.")
}

/** Refuses changes asked for by other websites, which would arrive with the person's cookie. */
export const sameOrigin = createMiddleware<Env>(async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const site = c.req.header("Sec-Fetch-Site")
    const origin = c.req.header("Origin")
    const host = c.req.header("Host") ?? new URL(c.req.url).host
    const elsewhere = origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host.toLowerCase())
    if (elsewhere || (site && site !== "same-origin" && site !== "none")) throw new ApiFailure("forbidden", "This request came from another site.")
  }
  await next()
})
