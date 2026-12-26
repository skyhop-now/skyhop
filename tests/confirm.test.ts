/** Confirming an email address: Sky answers once, then waits, and only for people who don't pay. */
import { createEmailVerificationToken } from "better-auth/api"
import { eq, like } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { account, subscription, usage, user } from "../server/db/schema.js"
import type { ApiError } from "../shared/api.js"
import { browser, getMe, gone, makeApp, newItinerary, ok, PASSWORD, signUp, uid, type Person, type TestApp } from "./helpers.js"

const QUESTION = { question: "Where do locals eat?", language: "en", trip: { places: [], days: [] } }
const ask = async (person: Person) => {
  const res = await person.post("/chat", QUESTION)
  const text = await res.text()
  return res.status === 200 ? 200 : `${res.status} ${(JSON.parse(text) as ApiError).error.code}`
}

let mail: ReturnType<typeof vi.fn<(url: unknown, init: RequestInit) => Promise<Response>>>
const sent = () => mail.mock.calls.map((call) => JSON.parse(call[1].body as string) as { to: string; text: string })
const tokenTo = (email: string) => sent().findLast((m) => m.to === email)?.text.match(/http:\/\/localhost\/login\?confirm=([\w.-]+)\n/)?.[1]
/** Every email was sent by the time the request was answered, or goes out right after. */
const mailed = async (count: number) => {
  await vi.waitFor(() => expect(mail.mock.calls.length).toBeGreaterThanOrEqual(count))
  expect(mail).toHaveBeenCalledTimes(count)
}
const skyCounts = async (t: TestApp) => (await t.db.select().from(usage).where(like(usage.key, "sky%"))).length

/** A server that can send email, which makes it ask. */
async function sender() {
  vi.stubEnv("RESEND_API_KEY", "key")
  vi.stubEnv("EMAIL_FROM", "SkyHop <hello@example.com>")
  return makeApp()
}

beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "")
  vi.stubEnv("MONID_API_KEY", "")
  vi.stubEnv("SKYHOP_PLANS", "on")
  mail = vi.fn(async () => Response.json({ id: "1" }))
  vi.stubGlobal("fetch", mail)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("someone who doesn't pay", () => {
  test("signs up as before, gets one email, and Sky answers once before it waits", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    expect(sent()[0].to).toBe(who.email)
    const me = await getMe(who)
    expect(me.access).toMatchObject({ plan: "free", mustConfirm: true, sky: { left: 1 } })
    expect(await ask(who)).toBe(200)
    expect((await getMe(who)).access).toMatchObject({ mustConfirm: true, sky: { left: 0 } })
    // Asking again waits for the address, and doesn't count anything more.
    const counted = await skyCounts(t)
    for (let i = 0; i < 3; i++) expect(await ask(who)).toBe("403 unconfirmed")
    expect(await skyCounts(t)).toBe(counted)
    expect((await getMe(who)).access.sky?.left).toBe(0)
  })

  test("asking many times at once still gets only that one answer", async () => {
    const t = await sender()
    const who = await signUp(t)
    const answers = await Promise.all(Array.from({ length: 8 }, () => ask(who)))
    expect(answers.filter((status) => status === 200)).toHaveLength(1)
    expect(answers.filter((status) => status === "403 unconfirmed")).toHaveLength(7)
    expect((await getMe(who)).access.sky?.left).toBe(0)
  })

  test("that one answer uses the free try, so confirming doesn't give another on Free", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    expect(await ask(who)).toBe(200)
    await ok(who.get(`/auth/verify-email?token=${tokenTo(who.email)}`))
    expect((await getMe(who)).access).toMatchObject({ mustConfirm: false, sky: { left: 0 } })
    expect(await ask(who)).toBe("402 plan_required")
  })

  test("a new account with the same inbox doesn't get another answer before confirming", async () => {
    const t = await sender()
    const name = uid().slice(0, 8)
    const first = await signUp(t, `ann.${name}@gmail.com`)
    expect(await ask(first)).toBe(200)
    await ok(first.post("/auth/delete-user", { password: PASSWORD }))
    const again = await signUp(t, `an.n${name}+2@gmail.com`)
    expect((await getMe(again)).access.mustConfirm).toBe(true)
    expect(await ask(again)).toBe("403 unconfirmed")
    const kept = await t.db.select().from(usage)
    expect(JSON.stringify(kept)).not.toContain(name)
    expect(kept.filter((u) => u.key.startsWith("sky-before-confirm:")).every((u) => u.userId === null)).toBe(true)
  })

  test("the one answer still counts toward the network and unpaid limits", async () => {
    const t = await sender()
    const from = { "X-Forwarded-For": "2001:db8:4:4::1" }
    const statuses = []
    for (let i = 0; i < 6; i++) {
      const person = await signUp(t)
      const res = await person.send("POST", "/chat", QUESTION, from)
      const text = await res.text()
      statuses.push(res.status === 200 ? 200 : `${res.status} ${(JSON.parse(text) as ApiError).error.code}`)
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, "422 limit_reached"])
    await t.db.delete(usage).where(like(usage.key, "sky-unpaid"))
    await t.db.insert(usage).values({ key: "sky-unpaid", period: new Date().toISOString().slice(0, 10), count: 200 })
    const other = await signUp(t)
    expect(await ask(other)).toBe("422 limit_reached")
    // Being turned away didn't use up their one answer.
    await t.db.delete(usage).where(like(usage.key, "sky-unpaid"))
    expect(await ask(other)).toBe(200)
    expect(await ask(other)).toBe("403 unconfirmed")
  })

  test("a try before confirming isn't used up when Sky fails", async () => {
    const t = await sender()
    const who = await signUp(t)
    vi.stubEnv("GEMINI_API_KEY", "x")
    vi.stubEnv("MONID_API_KEY", "x")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", async (url: unknown) => {
      if (String(url).includes("api.resend.com")) return Response.json({ id: "1" })
      return new Response("", { status: 400 })
    })
    expect(await ask(who)).toBe(200)
    expect((await getMe(who)).access.sky?.left).toBe(1)
    vi.stubEnv("GEMINI_API_KEY", "")
    vi.stubEnv("MONID_API_KEY", "")
    vi.stubGlobal("fetch", mail)
    expect(await ask(who)).toBe(200)
    expect(await ask(who)).toBe("403 unconfirmed")
  })

  test("is served once the link was opened, which works once and logs nobody in", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    const token = tokenTo(who.email)!
    expect(token).toBeTruthy()
    // On another device, where they aren't logged in.
    const phone = browser(t)
    await ok(phone.get(`/auth/verify-email?token=${token}`))
    expect(phone.cookies.size).toBe(0)
    expect((await getMe(who)).access.mustConfirm).toBe(false)
    expect(await ask(who)).toBe(200)
    expect((await getMe(who)).access.sky?.left).toBe(0)

    // Again, it changes nothing: not for them, and not for an account made later with that address.
    const before = await t.db.select().from(user).where(eq(user.id, who.id))
    await ok(phone.get(`/auth/verify-email?token=${token}`))
    expect(phone.cookies.size).toBe(0)
    expect(await t.db.select().from(user).where(eq(user.id, who.id))).toEqual(before)
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
    const again = await signUp(t, who.email)
    expect((await phone.get(`/auth/verify-email?token=${token}`)).status).toBe(401)
    expect((await getMe(again)).access.mustConfirm).toBe(true)
  })

  test("gets nowhere with a link that's old, made up or someone else's", async () => {
    const t = await sender()
    const [who, other] = [await signUp(t), await signUp(t)]
    await mailed(2)
    const old = await createEmailVerificationToken(process.env.BETTER_AUTH_SECRET!, who.email, undefined, -60, { userId: who.id })
    const forged = await createEmailVerificationToken("another-secret-another-secret-another-secret", who.email, undefined, 3600, { userId: who.id })
    for (const token of [old, forged, "nonsense"]) expect((await who.get(`/auth/verify-email?token=${token}`)).status, token).toBe(401)
    expect((await getMe(who)).access.mustConfirm).toBe(true)
    // The other's link confirms the other, whoever opens it.
    await ok(who.get(`/auth/verify-email?token=${tokenTo(other.email)}`))
    expect((await getMe(who)).access.mustConfirm).toBe(true)
    expect((await getMe(other)).access.mustConfirm).toBe(false)
  })

  test("is asked before the plans start too", async () => {
    vi.stubEnv("SKYHOP_PLANS", "off")
    const t = await sender()
    const who = await signUp(t)
    expect((await getMe(who)).access).toMatchObject({ plan: null, mustConfirm: true })
    expect(await ask(who)).toBe(200)
    expect(await ask(who)).toBe("403 unconfirmed")
    // Everything else works as it did.
    await newItinerary(who)
    await t.db.update(user).set({ emailVerified: true }).where(eq(user.id, who.id))
    expect(await ask(who)).toBe(200)
  })
})

describe("nobody else waits", () => {
  test("not someone with a plan, also one that was given", async () => {
    const t = await sender()
    for (const plan of ["plus", "premium"] as const) {
      const who = await signUp(t)
      await t.db.insert(subscription).values({ userId: who.id, plan })
      expect((await getMe(who)).access).toMatchObject({ plan, mustConfirm: false })
      expect(await ask(who), plan).toBe(200)
      // Until it ends. Then Sky still answers once, and waits after that.
      await t.db.update(subscription).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(subscription.userId, who.id))
      expect(await ask(who), plan).toBe(200)
      expect(await ask(who), plan).toBe("403 unconfirmed")
    }
  })

  test("not an account from before this was asked, nor one with Google or Apple", async () => {
    const t = await sender()
    const [early, social] = [await signUp(t), await signUp(t)]
    // What the migration does to every account that's there.
    await t.db.update(user).set({ mustConfirm: false }).where(eq(user.id, early.id))
    await t.db.insert(account).values({ id: uid(), userId: social.id, providerId: "google", accountId: uid() })
    for (const who of [early, social]) {
      expect((await getMe(who)).access.mustConfirm).toBe(false)
      expect(await ask(who)).toBe(200)
    }
  })

  test("nobody at all where no email can be sent, and nothing is sent", async () => {
    const t = await makeApp()
    const who = await signUp(t)
    expect((await getMe(who)).access.mustConfirm).toBe(false)
    expect(await ask(who)).toBe(200)
    await gone(who.post("/me/confirmation", undefined))
    expect(mail).not.toHaveBeenCalled()
  })
})

describe("sending it again", () => {
  test("works for whoever is logged in, a few times a day", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    for (let i = 0; i < 4; i++) await gone(who.post("/me/confirmation", undefined))
    await mailed(5)
    const refusal = await who.post("/me/confirmation", undefined)
    expect([refusal.status, ((await refusal.json()) as ApiError).error.code]).toEqual([422, "limit_reached"])
    await mailed(5)
    // The newest link works, and then there's nothing more to send.
    await ok(who.get(`/auth/verify-email?token=${tokenTo(who.email)}`))
    await gone(who.post("/me/confirmation", undefined))
    await mailed(5)
  })

  test("one that couldn't be sent doesn't count towards the day's few", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    mail.mockImplementation(async () => Response.json({ message: "no" }, { status: 403 }))
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    for (let i = 0; i < 3; i++) expect((await who.post("/me/confirmation", undefined)).status).toBe(503)
    quiet.mockRestore()
    mail.mockImplementation(async () => Response.json({ id: "1" }))
    // With those counted, the second of these would be one too many for the inbox.
    for (let i = 0; i < 2; i++) await gone(who.post("/me/confirmation", undefined))
  })

  test("can't fill an inbox with more accounts, or with Better Auth's own way of asking", async () => {
    const t = await sender()
    const name = uid().slice(0, 8)
    const first = await signUp(t, `ann.${name}@gmail.com`)
    for (let i = 0; i < 4; i++) await gone(first.post("/me/confirmation", undefined))
    await mailed(5)
    // The same inbox under other names: signing up works, quietly without an email.
    const second = await signUp(t, `an.n${name}+2@gmail.com`)
    expect((await second.post("/me/confirmation", undefined)).status).toBe(422)
    for (const who of [first, second, browser(t)]) expect((await who.post("/auth/send-verification-email", { email: first.email })).status).toBe(404)
    await mailed(5)
    // Whose inbox it was can't be read from what's kept.
    expect(JSON.stringify(await t.db.select().from(usage))).not.toContain(name)
  })

  test("stops for everyone together after a day's worth", async () => {
    const t = await sender()
    await t.db.insert(usage).values({ key: "confirm-everyone", period: new Date().toISOString().slice(0, 10), count: 200 })
    const who = await signUp(t)
    expect((await who.post("/me/confirmation", undefined)).status).toBe(422)
    expect(mail).not.toHaveBeenCalled()
    // They're in, and can plan.
    expect((await getMe(who)).user.email).toBe(who.email)
  })

  test("says so when the email can't be sent, without saying why", async () => {
    const t = await sender()
    const who = await signUp(t)
    await mailed(1)
    mail.mockImplementation(async () => Response.json({ message: `No such address: ${who.email}` }, { status: 500 }))
    vi.spyOn(console, "error").mockImplementation(() => {})
    const res = await who.post("/me/confirmation", undefined)
    const text = await res.text()
    expect(res.status).toBe(503)
    expect(text).not.toContain(who.email)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(who.email)
    vi.restoreAllMocks()
  })

  test("needs someone who's logged in, on our own site", async () => {
    const t = await sender()
    const who = await signUp(t)
    expect((await browser(t).post("/me/confirmation", undefined)).status).toBe(401)
    expect((await who.send("POST", "/me/confirmation", undefined, { Origin: "https://evil.example" })).status).toBe(403)
    await mailed(1)
  })
})
