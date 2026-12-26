import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { HTTPException } from "hono/http-exception"
import { LIMITS, type ApiError, type Config } from "../shared/api.js"
import { user } from "./db/schema.js"
import { ApiFailure, forLog, type Deps, type Env } from "./http.js"
import { authConfig } from "./auth.js"
import { startMacSignIn } from "./mac.js"
import { metricsConfig } from "./metrics.js"
import { sellsPlans } from "./plans.js"
import { optionalUser, requireUser, sameOrigin } from "./session.js"
import { avatars } from "./routes/avatars.js"
import { chat } from "./routes/chat.js"
import { invitations } from "./routes/invitations.js"
import { lookups } from "./routes/lookups.js"
import { itineraries } from "./routes/itineraries.js"
import { me } from "./routes/me.js"
import { payments } from "./routes/payments.js"

const failure = (code: ApiError["error"]["code"], message: string): ApiError => ({ error: { code, message } })

/** Every /api endpoint. */
export function createApp({ db, auth }: Deps) {
  const app = new Hono<Env>().basePath("/api")

  app.use(async (c, next) => {
    c.set("db", db)
    c.set("auth", auth)
    await next()
    c.res.headers.set("X-Content-Type-Options", "nosniff")
    // Everything here is someone's own; routes that may be cached say so themselves.
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store")
  })
  app.use(bodyLimit({ maxSize: LIMITS.bodyBytes, onError: () => Response.json(failure("too_large", "That's too big to save."), { status: 413 }) }))

  app.get("/health", async (c) => {
    // A real table, so this also fails when the tables were never made.
    await db.select({ id: user.id }).from(user).limit(1)
    return c.json({ ok: true })
  })
  app.get("/config", (c) => c.json({ ...authConfig(), payments: sellsPlans(), metrics: metricsConfig(c.req.raw.headers) } satisfies Config))
  app.get("/auth/mac/start", startMacSignIn)
  app.on(["GET", "POST"], "/auth/*", (c) => auth.handler(c.req.raw))

  app.use("/me/*", sameOrigin, requireUser)
  app.use("/itineraries/*", sameOrigin, requireUser)
  app.use("/invitations/*", sameOrigin)
  // Looking at a code is how a signed-out person sees the trip they're invited to. Joining still needs an account.
  app.use("/invitations/code/look", optionalUser)
  app.use("/invitations/*", async (c, next) => {
    if (c.req.method === "POST" && c.req.path.endsWith("/invitations/code/look")) return next()
    return requireUser(c, next)
  })
  app.use("/avatars/*", requireUser)
  app.use("/chat", sameOrigin, requireUser)
  app.route("/chat", chat)
  app.route("/me", me)
  app.route("/payments", payments)
  app.route("/itineraries", itineraries)
  app.route("/avatars", avatars)
  app.route("/invitations", invitations)
  app.route("/", lookups)

  app.notFound((c) => c.json(failure("not_found", "There's nothing here."), 404))
  app.onError((e, c) => {
    if (e instanceof ApiFailure) {
      if (e.retryAfter) c.header("Retry-After", String(e.retryAfter))
      return c.json(failure(e.code, e.message), e.status)
    }
    if (e instanceof HTTPException) return c.json(failure("bad_request", e.message || "Bad request."), e.status)
    console.error(c.req.method, c.req.path, forLog(e))
    return c.json(failure("internal", "Something went wrong on our side. Try again."), 500)
  })
  return app
}
