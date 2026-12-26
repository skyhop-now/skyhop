import { createPrivateKey, sign } from "node:crypto"
import { betterAuth } from "better-auth"
import { APIError, createAuthMiddleware } from "better-auth/api"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { and, eq, isNotNull, like } from "drizzle-orm"
import type { Config } from "../shared/api.js"
import type { Db } from "./db/client.js"
import * as schema from "./db/schema.js"
import { CONFIRM_FOR, ConfirmBudgetUsed, countConfirmation, uncountConfirmation } from "./confirm.js"
import { canSendEmail, sendConfirmation, sendPasswordReset } from "./email.js"
import { countResetMail, uncountResetMail } from "./email-budget.js"
import { afterwards, forLog } from "./http.js"
import { macSignIn } from "./mac.js"
import { count } from "./metrics.js"
import { canPay, forgetCustomer } from "./polar.js"
import { countOne, inbox, scrambled, today, uncountOne } from "./usage.js"

const DAY = 60 * 60 * 24
/** Password emails to one inbox in a day. Anyone can ask for them, from as many networks as they like. */
const RESETS_PER_DAY = 5

/** Wrong passwords for one account in a day. Each network has its own limit, but someone can have many. A reset starts it again. */
const WRONG_PER_DAY = 50
const triesOf = (email: string) => ({ key: `sign-in:${scrambled("sign-in", email.trim().toLowerCase())}`, period: today() })
const signsIn = (ctx: { path?: string; body?: { email?: unknown } }) => (ctx.path === "/sign-in/email" && typeof ctx.body?.email === "string" ? ctx.body.email : null)

const google = () => {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = process.env
  return clientId && clientSecret ? { clientId, clientSecret, prompt: "select_account" as const } : null
}

/** Reads a .p8 file's text, even if pasting it into a settings page lost its line breaks or its first and last lines, or added quotes. */
function readKey(text: string) {
  const der = Buffer.from(text.replaceAll(/\\[rn]|-----[^-]*-----|[^A-Za-z0-9+/=]/g, ""), "base64")
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" })
}

/** A setting without the spaces a paste may bring along. */
const setting = (name: string) => process.env[name]?.trim() || undefined

/** Apple's client secret is a token signed with your key. Apple allows six months; this one lasts 30 days, and every new instance makes its own. */
function appleSecret(clientId: string) {
  const secret = setting("APPLE_CLIENT_SECRET")
  if (secret) return secret
  const [team, keyId, privateKey] = ["APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"].map(setting)
  if (!team || !keyId || !privateKey) {
    console.error("auth: APPLE_CLIENT_ID is set, but APPLE_TEAM_ID, APPLE_KEY_ID or APPLE_PRIVATE_KEY is empty, so Apple sign-in is off.")
    return null
  }
  try {
    const key = readKey(privateKey)
    const now = Math.floor(Date.now() / 1000)
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const content = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: team, iat: now, exp: now + 30 * DAY, aud: "https://appleid.apple.com", sub: clientId })}`
    return `${content}.${sign("sha256", Buffer.from(content), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
  } catch {
    // A bad key shouldn't take the other ways of signing in down with it.
    console.error("auth: APPLE_PRIVATE_KEY can't be read, so Apple sign-in is off.")
    return null
  }
}

const apple = () => {
  const clientId = setting("APPLE_CLIENT_ID")
  const clientSecret = clientId && appleSecret(clientId)
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** Which ways of signing in are set up on this server. */
export const authConfig = (): Omit<Config, "payments" | "metrics"> => ({ google: google() !== null, apple: apple() !== null, passwordReset: canSendEmail(), macApp: true })

/** The addresses Vercel gives this deployment, the one people use first. */
function hostedUrls() {
  const { BETTER_AUTH_URL, VERCEL_ENV, VERCEL_PROJECT_PRODUCTION_URL, VERCEL_BRANCH_URL, VERCEL_URL } = process.env
  const production = VERCEL_ENV === "preview" ? undefined : VERCEL_PROJECT_PRODUCTION_URL
  const hosts = [production, VERCEL_BRANCH_URL, VERCEL_URL].filter((host) => host !== undefined && host !== "")
  // A preview has its own address, so the main site's setting doesn't apply there.
  const own = VERCEL_ENV === "preview" ? undefined : BETTER_AUTH_URL
  if (own && !/^https?:\/\/[^/]/.test(own)) throw new Error("BETTER_AUTH_URL must be the site's full address, like https://example.com")
  return [...(own ? [new URL(own).origin] : []), ...hosts.map((host) => `https://${host}`)]
}

function secretFor(production: boolean) {
  const secret = process.env.BETTER_AUTH_SECRET
  if (!production) return secret || "only-for-development-never-on-a-real-site"
  if (!secret || secret.length < 32) throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Make one with: openssl rand -base64 32")
  return secret
}

type Options = {
  /** Requires a real secret and https, and limits attempts. */
  production?: boolean
}

export function createAuth(db: Db, { production = process.env.NODE_ENV === "production" }: Options = {}) {
  const secret = secretFor(production)
  const urls = production ? hostedUrls() : []
  if (production && urls.length === 0) throw new Error("Set BETTER_AUTH_URL to the site's address, like https://example.com")
  const [googleOptions, appleOptions] = [google(), apple()]

  return betterAuth({
    appName: "SkyHop",
    secret,
    // In development the port can be anything, so it comes from the request.
    baseURL: production ? urls[0] : { allowedHosts: ["localhost", "localhost:*", "127.0.0.1", "127.0.0.1:*"], protocol: "http", fallback: "http://localhost:5173" },
    trustedOrigins: (request) => {
      // The site's own address is always fine, whichever of its domains it was opened on. A browser can't fake Host.
      const host = request?.headers.get("host")
      return [
        ...urls,
        ...(production ? [] : ["http://localhost:*", "http://127.0.0.1:*"]),
        ...(host && /^[\w.:[\]-]+$/.test(host) ? [`${production ? "https" : "http"}://${host}`] : []),
        // Apple posts its answer from its own site.
        ...(appleOptions ? ["https://appleid.apple.com"] : []),
      ]
    },
    database: drizzleAdapter(db, {
      provider: "pg",
      transaction: true,
      schema: { user: schema.user, session: schema.session, account: schema.account, verification: schema.verification, rateLimit: schema.rateLimit },
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      ...(canSendEmail() && {
        sendResetPassword: async ({ user, url, token }: { user: { email: string }; url: string; token: string }) => {
          // Nobody is told, as that would give away who has an account. Earlier links still work.
          const inboxLimit = { key: `reset:${scrambled("inbox", inbox(user.email))}`, period: today() }
          if (!(await countOne(db, inboxLimit, RESETS_PER_DAY))) return
          if (!(await countResetMail(db))) {
            await uncountOne(db, inboxLimit)
            return
          }
          try {
            await sendPasswordReset(user.email, `${new URL(url).origin}/login?reset=${token}`)
          } catch (e) {
            // One that never went out doesn't use up the day's budget, or their tries.
            await uncountResetMail(db)
            await uncountOne(db, inboxLimit)
            throw e
          }
        },
      }),
      onPasswordReset: async ({ user }) => {
        // The link went to their inbox, so the address is theirs. Google and Apple can now join this account.
        await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, user.id))
        // Links from earlier emails stop working too.
        await db.delete(schema.usage).where(eq(schema.usage.key, triesOf(user.email).key))
        await db.delete(schema.verification).where(and(eq(schema.verification.value, user.id), like(schema.verification.identifier, "reset-password:%")))
      },
    },
    // Nothing waits for it but Sky (server/confirm.ts), so signing up goes on as before. The link doesn't log anyone in.
    ...(canSendEmail() && {
      emailVerification: {
        sendOnSignUp: true,
        expiresIn: CONFIRM_FOR,
        sendVerificationEmail: async ({ user, url, token }: { user: { email: string }; url: string; token: string }) => {
          // Quietly for one inbox, like a reset: an account can be made with anyone's address.
          const counted = await countConfirmation(db, user.email)
          if (counted === "inbox") return
          // Asking again says so. Signing up still works: they can plan, and Sky waits.
          if (counted === "budget") throw new ConfirmBudgetUsed()
          // Our own page asks for it, so a mail scanner that only opens links confirms nothing.
          try {
            await sendConfirmation(user.email, `${new URL(url).origin}/login?confirm=${token}`)
          } catch (e) {
            // One that never went out doesn't use up their tries for the day.
            await uncountConfirmation(db, user.email)
            throw e
          }
        },
      },
    }),
    hooks: {
      // Counted first and taken back when it's right, so many at once can't get past it. The same for an address without an account.
      before: createAuthMiddleware(async (ctx) => {
        const email = signsIn(ctx)
        if (email && !(await countOne(db, triesOf(email), WRONG_PER_DAY))) throw new APIError("TOO_MANY_REQUESTS", { code: "TOO_MANY_TRIES", message: "Too many wrong passwords for this account. Reset it, or try again tomorrow." })
      }),
      after: createAuthMiddleware(async (ctx) => {
        const email = signsIn(ctx)
        if (email && ctx.context.newSession) await uncountOne(db, triesOf(email))
      }),
    },
    plugins: [macSignIn()],
    socialProviders: { ...(googleOptions && { google: googleOptions }), ...(appleOptions && { apple: appleOptions }) },
    account: {
      accountLinking: {
        enabled: true,
        // Someone can sign up with a stranger's address and a password. Nothing joins that account until its address
        // is proven, so the real owner never ends up sharing it. No provider is trusted without a verified address.
        requireLocalEmailVerified: true,
        trustedProviders: [],
        allowDifferentEmails: false,
      },
      updateAccountOnSignIn: false,
    },
    // No cookie cache: signing out and deleting an account work at once, everywhere.
    session: { expiresIn: 30 * DAY, updateAge: DAY, cookieCache: { enabled: false } },
    user: {
      deleteUser: {
        enabled: true,
        // First, or they'd go on paying for an account that's gone. If Polar doesn't answer, the account stays and they can try again.
        beforeDelete: async ({ id }) => {
          const [paying] = await db.select({ id: schema.subscription.polarId }).from(schema.subscription).where(and(eq(schema.subscription.userId, id), isNotNull(schema.subscription.polarId)))
          if (paying || canPay()) await forgetCustomer(id)
        },
      },
    },
    rateLimit: {
      enabled: production,
      storage: "database",
      // Checking who's signed in happens on every page and shouldn't write to the database.
      customRules: { "/get-session": false, "/sign-in/email": { window: 60, max: 10 }, "/sign-up/email": { window: 60, max: 5 }, "/delete-user": { window: 60, max: 5 } },
    },
    advanced: {
      useSecureCookies: production,
      disableOriginCheck: false,
      // Vercel sets both itself and drops whatever a visitor sends.
      ipAddress: { ipAddressHeaders: ["x-vercel-forwarded-for", "x-forwarded-for"] },
      // Emails go out after the answer, so its timing doesn't tell whether an address has an account.
      backgroundTasks: { handler: afterwards },
    },
    // The name and picture change through /api/me, which checks them. Provider tokens are never used.
    // Checking a password on its own isn't either, and would allow far more guesses than changing it does.
    // The confirmation email is sent again through /api/me/confirmation, only to whoever is logged in.
    disabledPaths: ["/send-verification-email", "/verify-password", "/update-user", "/get-access-token", "/refresh-token", "/account-info"],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            // Apple may give no name, and neither provider follows our limits.
            const name = user.name.replaceAll("\0", "").trim().slice(0, 100) || user.email.split("@")[0].slice(0, 100)
            const image = user.image && user.image.length <= 2000 && /^https:\/\/[^\0]+$/.test(user.image) ? user.image : null
            return { data: { ...user, name, image } }
          },
          after: async (user, ctx) => {
            const headers = ctx?.headers ?? ctx?.request?.headers
            if (headers) count("signed up", user.id, headers, { with: ctx?.path === "/sign-up/email" ? "email" : ((ctx?.params as { id?: string } | undefined)?.id ?? "other") })
          },
        },
      },
      // Only who they are matters, so the keys to their Google or Apple account aren't kept.
      account: { create: { before: async (account) => ({ data: { ...account, accessToken: null, refreshToken: null, idToken: null } }) } },
    },
    // Our login page explains what went wrong when Google or Apple sends someone back without a usable answer.
    // Anything unexpected is thrown on to the app, which logs it without the values in it.
    onAPIError: { errorURL: "/login", throw: true },
    logger: { log: (level, message, ...details) => console[level]("auth:", forLog(message), ...details.map(forLog)) },
    telemetry: { enabled: false },
  })
}

export type Auth = ReturnType<typeof createAuth>
