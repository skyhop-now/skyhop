import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { format } from "node:util"
import { eq, sql } from "drizzle-orm"
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest"
import { account, itinerary, session, user, userSettings, verification } from "../server/db/schema.js"
import { ORIGIN, PASSWORD, aPlace, browser, getMe, makeApp, newItinerary, ok, refused, signUp, uid, type TestApp } from "./helpers.js"
import { countOne, scrambled, today } from "../server/usage.js"

let t: TestApp
beforeAll(async () => {
  t = await makeApp()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const anEmail = () => `${uid()}@example.com`
const signIn = (b: ReturnType<typeof browser>, email: string, password = PASSWORD) => b.post("/auth/sign-in/email", { email, password })

describe("email and password", () => {
  test("signing up logs you in", async () => {
    const who = await signUp(t)
    expect((await getMe(who)).user).toEqual({ id: who.id, name: "Test person", email: who.email, image: null, publicId: expect.any(String) })
  })

  test("signing in works from another browser, whatever the capitals", async () => {
    const who = await signUp(t)
    const other = browser(t)
    await ok(signIn(other, who.email.toUpperCase()))
    expect((await getMe(other)).user.id).toBe(who.id)
  })

  test("a wrong password and an unknown address get the same answer", async () => {
    const who = await signUp(t)
    const other = browser(t)
    const [wrong, unknown] = [await signIn(other, who.email, "not the password"), await signIn(other, anEmail())]
    expect([wrong.status, unknown.status]).toEqual([401, 401])
    expect(await wrong.json()).toEqual(await unknown.json())
    await refused(other.get("/me"), 401)
  })

  test("an address has one account, whatever its capitals", async () => {
    const who = await signUp(t)
    const res = await browser(t).post("/auth/sign-up/email", { name: "Someone", email: who.email.toUpperCase(), password: PASSWORD })
    expect(res.status).toBe(422)
    expect(await t.db.select().from(user).where(eq(user.email, who.email))).toHaveLength(1)
  })

  test("nobody can check guesses at a password without using it", async () => {
    const who = await signUp(t)
    expect((await who.post("/auth/verify-password", { password: PASSWORD })).status).toBe(404)
  })

  test("passwords have 8 to 128 characters", async () => {
    for (const [length, status] of [[7, 400], [8, 200], [128, 200], [129, 400]]) {
      const res = await browser(t).post("/auth/sign-up/email", { name: "Someone", email: anEmail(), password: "a".repeat(length) })
      expect(res.status, `${length} characters`).toBe(status)
    }
  })

  test("a broken answer from Google goes back to our login page", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "client")
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret")
    const res = await browser(await makeApp()).get("/auth/callback/google?code=x")
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toMatch(/^\/login\?error=/)
  })

  test("signing out ends the session, even for a copy of the cookie", async () => {
    const who = await signUp(t)
    const cookie = [...who.cookies].map(([k, v]) => `${k}=${v}`).join("; ")
    await ok(who.post("/auth/sign-out", {}))
    await refused(browser(t).get("/me", { Cookie: cookie }), 401)
  })

  test("the cookie can't be read by scripts and is renewed by using the app", async () => {
    const b = browser(t)
    const email = anEmail()
    const res = await b.post("/auth/sign-up/email", { name: "Someone", email, password: PASSWORD })
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=2592000;.*HttpOnly; SameSite=Lax/i)
    expect((await b.get("/me")).headers.get("set-cookie")).toBeNull()
    const { id } = (await getMe(b)).user
    await t.db.update(session).set({ expiresAt: new Date(Date.now() + 20 * 86_400_000) }).where(eq(session.userId, id))
    expect((await b.get("/me")).headers.get("set-cookie")).toMatch(/Max-Age=2592000/i)
  })
})

describe("deleting the account", () => {
  test("takes everything with it", async () => {
    const who = await signUp(t)
    await newItinerary(who)
    expect((await who.post("/auth/delete-user", { password: "not the password" })).status).toBe(400)
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
    await refused(who.get("/me"), 401)
    expect(await t.db.select().from(user).where(eq(user.id, who.id))).toEqual([])
    for (const table of [session, account, itinerary, userSettings]) expect(await t.db.select().from(table).where(eq(table.userId, who.id))).toEqual([])
    expect((await signIn(browser(t), who.email)).status).toBe(401)
  })

  test("without a password, needs a recent login", async () => {
    const who = await signUp(t)
    await t.db.update(session).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(session.userId, who.id))
    expect((await who.post("/auth/delete-user", {})).status).toBe(400)
    await getMe(who)
  })
})

describe("other websites", () => {
  test("can't change anything", async () => {
    const who = await signUp(t)
    const change = (headers: Record<string, string>) => who.send("PATCH", "/me", { name: "Changed" }, headers)
    await refused(change({ Origin: "https://evil.example" }), 403)
    await refused(change({ Origin: "null" }), 403)
    await refused(change({ Origin: `${ORIGIN}:81` }), 403)
    await refused(change({ "Sec-Fetch-Site": "cross-site" }), 403)
    await refused(change({ "Sec-Fetch-Site": "same-site" }), 403)
    await ok(change({ "Sec-Fetch-Site": "same-origin" }))
  })

  test("can't sign people in or out", async () => {
    const who = await signUp(t)
    expect((await who.send("POST", "/auth/sign-out", {}, { Origin: "https://evil.example" })).status).toBe(403)
    const login = { email: who.email, password: PASSWORD }
    expect((await browser(t).send("POST", "/auth/sign-in/email", login, { Origin: "https://evil.example" })).status).toBe(403)
    await getMe(who)
  })
})

describe("password reset", () => {
  /** Signing up sends an email too, to confirm the address: tests/confirm.test.ts. */
  const resetsOnly = (mail: (url: unknown, init: RequestInit) => Promise<Response>) => async (url: unknown, init: RequestInit) =>
    String(init.body).includes("/login?confirm=") ? Response.json({ id: "0" }) : mail(url, init)

  test("nobody can fill someone's inbox, also from many networks or with a second account for it", async () => {
    vi.stubEnv("RESEND_API_KEY", "key")
    vi.stubEnv("EMAIL_FROM", "SkyHop <hello@example.com>")
    const mail = vi.fn(async (_url: unknown, _init: RequestInit) => Response.json({ id: "1" }))
    vi.stubGlobal("fetch", resetsOnly(mail))
    const own = await makeApp()
    const name = uid()
    const [first, second] = [await signUp(own, `${name}@example.com`), await signUp(own, `${name}+2@example.com`)]
    for (const { email } of [first, first, first, second, second, second, first]) await ok(browser(own).post("/auth/request-password-reset", { email }))
    const other = await signUp(own)
    await ok(browser(own).post("/auth/request-password-reset", { email: other.email }))
    const to = () => mail.mock.calls.map((call) => (JSON.parse(call[1].body as string) as { to: string }).to)
    await vi.waitFor(() => expect(to()).toContain(other.email))
    expect(to()).toHaveLength(6)
  })

  test("doesn't say who has an account, ends other sessions and works once", async () => {
    vi.stubEnv("RESEND_API_KEY", "key")
    vi.stubEnv("EMAIL_FROM", "SkyHop <hello@example.com>")
    const mail = vi.fn(async (_url: unknown, _init: RequestInit) => Response.json({ id: "1" }))
    vi.stubGlobal("fetch", resetsOnly(mail))
    const own = await makeApp()
    const who = await signUp(own)
    const visitor = browser(own)

    const known = await visitor.post("/auth/request-password-reset", { email: who.email })
    const unknown = await visitor.post("/auth/request-password-reset", { email: anEmail() })
    expect([known.status, unknown.status]).toEqual([200, 200])
    expect(await known.json()).toEqual(await unknown.json())
    await vi.waitFor(() => expect(mail).toHaveBeenCalledTimes(1))
    const sent = JSON.parse(mail.mock.calls[0][1].body as string) as { to: string; text: string }
    expect(sent.to).toBe(who.email)
    const token = sent.text.match(/http:\/\/localhost\/login\?reset=(\w+)\n/)?.[1]
    // Someone else's, and another of theirs.
    const other = await signUp(own)
    for (const { email } of [other, who]) await ok(visitor.post("/auth/request-password-reset", { email }))
    await vi.waitFor(() => expect(mail).toHaveBeenCalledTimes(3))
    const second = (JSON.parse(mail.mock.calls[2][1].body as string) as { text: string }).text.match(/reset=(\w+)/)?.[1]

    // Someone guessed too often, so even the right one is refused until then.
    for (let i = 0; i < 50; i++) await countOne(own.db, { key: `sign-in:${scrambled("sign-in", who.email)}`, period: today() }, 50)
    expect((await signIn(browser(own), who.email)).status).toBe(429)
    await ok(visitor.post("/auth/reset-password", { token, newPassword: "a brand new password" }))
    await ok(signIn(browser(own), who.email, "a brand new password"))
    await refused(who.get("/me"), 401)
    expect((await signIn(visitor, who.email)).status).toBe(401)
    await ok(signIn(visitor, who.email, "a brand new password"))
    expect((await visitor.post("/auth/reset-password", { token, newPassword: "another password" })).status).toBe(400)
    expect((await visitor.post("/auth/reset-password", { token: second, newPassword: "another password" })).status).toBe(400)
    expect(await own.db.select().from(verification)).toMatchObject([{ value: other.id }])
  })
})

describe("Google", () => {
  /** Signs in with a token from a pretend Google. */
  async function pretendGoogle() {
    vi.stubEnv("GOOGLE_CLIENT_ID", "client")
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret")
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }
    vi.stubGlobal("fetch", async () => Response.json({ keys: [jwk] }))
    const own = await makeApp()
    const enter = (email: string, verified = true, b = browser(own)) =>
      b.post("/auth/sign-in/social", { provider: "google", idToken: { token: idToken(privateKey, email, verified) } }).then((res) => ({ res, b }))
    return { own, enter }
  }
  function idToken(key: KeyObject, email: string, verified: boolean) {
    const now = Math.floor(Date.now() / 1000)
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url")
    const claims = { iss: "https://accounts.google.com", aud: "client", sub: `g-${email}`, email, email_verified: verified, name: "Owner", iat: now, exp: now + 600 }
    const content = `${part({ alg: "RS256", kid: "k" })}.${part(claims)}`
    return `${content}.${sign("sha256", Buffer.from(content), key).toString("base64url")}`
  }

  test("signs up, then signs in to the same account, and keeps none of Google's tokens", async () => {
    const { own, enter } = await pretendGoogle()
    const email = anEmail()
    const first = await enter(email)
    const again = await enter(email)
    expect([first.res.status, again.res.status]).toEqual([200, 200])
    expect((await getMe(first.b)).user.id).toBe((await getMe(again.b)).user.id)
    expect(await own.db.select().from(account)).toMatchObject([{ providerId: "google", accessToken: null, refreshToken: null, idToken: null }])
  })

  test("never joins an account someone else made with your address", async () => {
    const { own, enter } = await pretendGoogle()
    const squatter = await signUp(own)
    const { res, b } = await enter(squatter.email)
    expect(res.status).toBe(401)
    await refused(b.get("/me"), 401)
    expect(await own.db.select().from(account)).toMatchObject([{ providerId: "credential" }])
  })

  test("joins once the address is proven", async () => {
    const { own, enter } = await pretendGoogle()
    const who = await signUp(own)
    await own.db.update(user).set({ emailVerified: true }).where(eq(user.id, who.id))
    expect((await enter(who.email, false)).res.status).toBe(401)
    const { b } = await enter(who.email)
    expect((await getMe(b)).user.id).toBe(who.id)
  })
})

describe("Apple", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const file = privateKey.export({ type: "pkcs8", format: "pem" }) as string
  const isOn = async (key: string) => {
    for (const [name, value] of Object.entries({ APPLE_CLIENT_ID: "com.example.web ", APPLE_TEAM_ID: "TEAM", APPLE_KEY_ID: "KEY", APPLE_PRIVATE_KEY: key })) vi.stubEnv(name, value)
    return (await ok<{ apple: boolean }>(browser(t).get("/config"))).apple
  }

  test("takes the key however it was pasted", async () => {
    const body = file.replaceAll(/-----[^-]+-----/g, "").trim()
    const pasted = [file, file.trim(), file.replaceAll("\n", " "), file.replaceAll("\n", ""), file.replaceAll("\n", "\r\n"), file.replaceAll("\n", "\\n"), `"${file}"`, body]
    for (const key of pasted) expect(await isOn(key), JSON.stringify(key)).toBe(true)
  })

  test("is off without a key it can read, and never logs it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    for (const key of ["", file.split("\n")[0], "nonsense", file.slice(0, 90)]) expect(await isOn(key), key).toBe(false)
    expect(log).toHaveBeenCalled()
    expect(format(log.mock.calls)).not.toContain(file.split("\n")[1].slice(0, 20))
    log.mockRestore()
  })
})

describe("the hosted function", () => {
  const hosted = async (env: Record<string, string>, path = "/health") => {
    vi.resetModules()
    vi.spyOn(console, "error").mockImplementation(() => {})
    for (const name of ["DATABASE_URL", "POSTGRES_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL"]) vi.stubEnv(name, env[name] ?? "")
    const { GET } = await import("../api/index.js")
    return GET(new Request(`https://example.com/api${path}`))
  }
  const settings = { DATABASE_URL: "postgres://localhost:1/none", BETTER_AUTH_SECRET: "x1".repeat(20), BETTER_AUTH_URL: "https://example.com" }

  test("answers 503 until it's set up", async () => {
    for (const missing of Object.keys(settings)) {
      const res = await hosted({ ...settings, [missing]: "" })
      expect(res.status, missing).toBe(503)
      expect(await res.json()).toEqual({ error: { code: "unavailable", message: expect.any(String) } })
    }
    expect((await hosted({ ...settings, BETTER_AUTH_SECRET: "short" })).status).toBe(503)
  })

  test("says which setting is wrong", async () => {
    for (const address of ["example.com", "localhost:3000", "https://"]) {
      expect((await hosted({ ...settings, BETTER_AUTH_URL: address })).status, address).toBe(503)
      expect(vi.mocked(console.error).mock.lastCall?.join(" "), address).toContain("BETTER_AUTH_URL must be")
    }
  })

  test("finds the address behind Vercel's rewrite", async () => {
    for (const path of ["/config", "/config?__path=config", "/index?__path=config", "?__path=config"])
      expect(await (await hosted(settings, path)).json(), path).toEqual({ google: false, apple: false, passwordReset: false, macApp: true, payments: false, metrics: null, skyDisabled: false, mapsDisabled: false })
  })
})

test("the log never has what people typed, or their session", async () => {
  const own = await makeApp()
  const who = await signUp(own)
  const { id } = await newItinerary(who)
  const lines: string[] = []
  const spies = (["error", "warn", "log"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => void lines.push(format(...args))))
  const secrets = [who.email, "Test person", "SECRET NOTE", decodeURIComponent([...who.cookies.values()][0]).split(".")[0]]
  // Each of these fails with one of them among its values.
  await own.db.execute(sql`alter table place add constraint no_places check (name = '') not valid`)
  expect((await who.post(`/itineraries/${id}/places`, { place: aPlace({ notes: "SECRET NOTE" }) })).status).toBe(500)
  await own.db.execute(sql`alter table "user" add constraint no_people check (name = '') not valid`)
  expect((await browser(own).post("/auth/sign-up/email", { name: "Test person", email: `new-${who.email}`, password: PASSWORD })).status).toBe(422)
  await own.db.execute(sql`drop table session`)
  expect((await who.get("/me")).status).toBe(500)
  expect((await signIn(browser(own), who.email)).status).toBe(500)
  expect((await who.get("/auth/get-session")).status).toBe(500)
  spies.forEach((spy) => spy.mockRestore())
  const log = lines.join("\n")
  for (const reason of ["no_places", "no_people", 'relation "session" does not exist']) expect(log).toContain(reason)
  for (const secret of secrets) expect(log).not.toContain(secret)
})

test("too many tries in a row have to wait, on a hosted site", async () => {
  vi.stubEnv("BETTER_AUTH_URL", "https://example.com")
  const [{ createApp }, { createAuth }] = await Promise.all([import("../server/app.js"), import("../server/auth.js")])
  const app = createApp({ db: t.db, auth: createAuth(t.db, { production: true }) })
  const send = (ip: string) =>
    app.request("https://example.com/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://example.com", "X-Forwarded-For": ip },
      body: JSON.stringify({ email: anEmail(), password: PASSWORD }),
    })
  const statuses: number[] = []
  for (let i = 0; i < 11; i++) statuses.push((await send("203.0.113.7")).status)
  expect(statuses).toEqual([...Array<number>(10).fill(401), 429])
  expect((await send("203.0.113.8")).status).toBe(401)
})

test("guessing one account's password from many networks stops", async () => {
  const email = anEmail()
  await ok(browser(t).post("/auth/sign-up/email", { name: "A", email, password: PASSWORD }))
  const { usage } = await import("../server/db/schema.js")
  const counted = async () => (await t.db.select().from(usage)).filter((u) => u.key.startsWith("sign-in:") && u.count > 0)
  // The right one doesn't count.
  await t.db.delete(usage)
  await ok(signIn(browser(t), email))
  expect(await counted()).toEqual([])
  expect((await signIn(browser(t), email.toUpperCase(), "wrong-password")).status).toBe(401)
  const [row] = await counted()
  expect(row).toMatchObject({ count: 1 })
  expect(row!.key).not.toContain(email)
  await t.db.update(usage).set({ count: 50 })
  const refusedNow = await signIn(browser(t), email)
  expect([refusedNow.status, ((await refusedNow.json()) as { code: string }).code]).toEqual([429, "TOO_MANY_TRIES"])
})
