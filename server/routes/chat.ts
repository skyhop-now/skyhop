import { Hono } from "hono"
import { AskSky, type SkyEvent } from "../../shared/api.js"
import { ApiFailure, body, forLog, type Env, ipOf } from "../http.js"
import { SKY_OFF, skyDisabled } from "../kill-switch.js"
import { count } from "../metrics.js"
import { accessOf, spendQuestion, tripDaysOf } from "../plans.js"
import { askSky } from "../sky.js"
import { firstLeg, passFor, takePass } from "../sky-legs.js"

/** Questions for Sky. The answer comes in parts, one JSON object per line: see SkyEvent. */
export const chat = new Hono<Env>()

chat.post("/", async (c) => {
  const left = new AbortController()
  const { db, user } = c.var
  const { headers } = c.req.raw
  // Refuses when Sky isn't set up, before anything is counted. Nothing is asked until the first part is read.
  const asked = await body(c, AskSky)
  // Turned off with SKY_DISABLED: say so before anything is counted or asked of Gemini.
  if (skyDisabled()) throw new ApiFailure("unavailable", SKY_OFF)
  // Sky had the app do something, and goes on with the same question.
  const isNext = asked.went !== undefined
  const at = isNext ? await takePass(db, user.id, asked) : firstLeg()
  // One question in the metrics too.
  const trace = at.id
  const events = askSky(db, asked, left.signal, ({ model, read, wrote, seconds }) =>
    // The names PostHog knows, so that it can work out what Sky costs.
    count("$ai_generation", user.id, headers, { $ai_trace_id: trace, $ai_provider: "gemini", $ai_model: model, $ai_input_tokens: read, $ai_output_tokens: wrote, $ai_latency: seconds }),
    { at, passFor: (leg) => passFor(user.id, asked.question, leg) },
    await tripDaysOf(db, user.id),
  )
  // Vercel sets the first itself and drops what a visitor sends, so it can't be made up.
  const ip = ipOf(c)
  const { giveBack, plan } = await (isNext ? { giveBack: async () => {}, plan: (await accessOf(db, user)).plan } : spendQuestion(db, user, ip).catch((e: unknown) => {
    // Our own words, so they say which limit it was.
    if (e instanceof ApiFailure) count("hit a limit", user.id, headers, { why: e.message })
    throw e
  }))
  const about = { plan: plan ?? "none", language: asked.language }
  if (!isNext) count("asked Sky", user.id, headers, { ...about, files: asked.files.length, places: asked.trip.places.length, days: asked.trip.days.length, first: asked.earlier.length === 0 })
  const from = Date.now()
  let spots = 0
  const ended = (how: string) => count("Sky finished", user.id, headers, { ...about, how, spots, seconds: Math.round((Date.now() - from) / 1000) })
  let gotSomething = isNext
  /** The browser comes back for the rest. */
  let goesOn = false
  const encoder = new TextEncoder()
  const line = (event: SkyEvent) => encoder.encode(`${JSON.stringify(event)}\n`)
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await events.next()
        if (done) {
          controller.close()
          if (!goesOn) ended("answered")
        } else {
          if (value.type === "spots") spots += value.spots.length
          if (value.type === "use" && value.next) goesOn = true
          gotSomething ||= ["answer", "spots", "edit", "hotels", "use"].includes(value.type)
          controller.enqueue(line(value))
        }
      } catch (e) {
        if (left.signal.aborted) return
        // It went wrong here before they got anything, so it doesn't count. Leaving early does.
        if (!gotSomething) await giveBack().catch((e: unknown) => console.error("chat:", forLog(e)))
        // Too late for an error status.
        if (!(e instanceof ApiFailure)) console.error("chat:", forLog(e))
        controller.enqueue(line({ type: "error", code: e instanceof ApiFailure ? "unavailable" : "internal", message: e instanceof ApiFailure ? e.message : "Something went wrong on our side. Try again." }))
        controller.close()
        ended("failed")
      }
    },
    // The person left or asked something else.
    async cancel() {
      left.abort()
      ended("stopped")
      await events.return(undefined)
    },
  })
  return c.body(stream, 200, { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" })
})
