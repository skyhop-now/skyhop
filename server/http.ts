import { DrizzleQueryError } from "drizzle-orm"
import type { Context } from "hono"
import { HTTPException } from "hono/http-exception"
import type { z } from "zod"
import type { ErrorCode, User } from "../shared/api.js"
import type { Auth } from "./auth.js"
import type { Db } from "./db/client.js"

/** What the app needs to run. Tests pass their own. */
export type Deps = { db: Db; auth: Auth }
/** `user` is set on every route behind `requireUser`. */
export type Env = { Variables: Deps & { user: User } }

const STATUS = { bad_request: 400, unauthorized: 401, plan_required: 402, forbidden: 403, unconfirmed: 403, not_found: 404, conflict: 409, too_large: 413, limit_reached: 422, unavailable: 503, internal: 500 } as const

/** Throw this from any route; `message` is shown to people. */
export class ApiFailure extends HTTPException {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(STATUS[code], { message })
    this.code = code
  }
}

export const notFound = (what: string) => new ApiFailure("not_found", `This ${what} doesn't exist.`)

/**
 * What to log about an error. A failed query's own message lists every value in it, and Postgres's `detail` repeats
 * some, so an email address, a note or a session token could end up in the log. Its cause says enough.
 */
export function forLog(e: unknown): string {
  if (e instanceof DrizzleQueryError) return e.cause ? forLog(e.cause) : "A query failed."
  if (!(e instanceof Error)) return typeof e === "string" ? e.replace(/\nparams: [^]*/, "") : typeof e
  const { code } = e as { code?: unknown }
  return `${typeof code === "string" ? `${code} ` : ""}${e.stack ?? e.message}`
}

/** The request's JSON, checked. */
export async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const json: unknown = await c.req.json().catch(() => {
    throw new ApiFailure("bad_request", "The request isn't valid JSON.")
  })
  const result = schema.safeParse(json)
  if (result.success) return result.data
  const [issue] = result.error.issues
  throw new ApiFailure("bad_request", `${issue.path.join(".") || "Request"}: ${issue.message}`)
}

/** Vercel's own header can't be made up by the person asking. */
export const ipOf = (c: Context) => (c.req.header("x-vercel-forwarded-for") ?? c.req.header("x-forwarded-for") ?? "").split(",")[0].trim()

/** Work that was started after an answer, and hasn't finished. Tests wait for it, so the next one doesn't see it. */
const pending = new Set<Promise<unknown>>()

/** Lets work finish after the answer is sent. Vercel would otherwise pause the function; elsewhere it just runs. */
export function afterwards(work: Promise<unknown>) {
  pending.add(work)
  void work.finally(() => pending.delete(work))
  const vercel = (globalThis as Record<symbol, { get?: () => { waitUntil?: (work: Promise<unknown>) => void } | undefined } | undefined>)[
    Symbol.for("@vercel/request-context")
  ]
  vercel?.get?.()?.waitUntil?.(work)
}

/** Waits until that work has finished. Only tests need this: a request answers before it. */
export async function finishedAfterwards() {
  while (pending.size) await Promise.allSettled([...pending])
}
