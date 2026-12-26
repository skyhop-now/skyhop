import { and, eq, ne } from "drizzle-orm"
import type { Auth } from "./auth.js"
import type { Db } from "./db/client.js"
import { account, user } from "./db/schema.js"
import { canSendEmail } from "./email.js"
import { ApiFailure, forLog } from "./http.js"
import { countOf, countOne, dailyLimit, inbox, scrambled, today, uncountOne } from "./usage.js"

/**
 * Confirming an email address. Signing up and planning never wait for it: only Sky does, after one answer, for people
 * who don't pay, as each of its answers costs money and an address is otherwise free to make up. Better Auth makes and checks the link.
 */

/** How long a link works, in seconds. */
export const CONFIRM_FOR = 60 * 60 * 24
/** Confirmation emails to one inbox in a day, signing up included. An account can be made with anyone's address. */
const PER_INBOX = 5
/** To everyone together in a day. Accounts are easy to make, and each one sends an email to an address that may be a stranger's. */
const PER_DAY = 200

const TOO_MANY = "That's enough emails for one day. Check your spam folder, or try again tomorrow."
const NOT_NOW = "Couldn't send the email. Try again in a minute."

const toInbox = (email: string) => ({ key: `confirm:${scrambled("inbox", inbox(email))}`, period: today() })
const toEveryone = () => ({ key: "confirm-everyone", period: today() })
const askedAgain = dailyLimit("confirm", PER_INBOX, TOO_MANY)

/** Counts one more email to this address, unless that's too many. The inbox first, so one address can't use up everyone's. */
export const countConfirmation = async (db: Db, email: string) => (await countOne(db, toInbox(email), PER_INBOX)) && (await countOne(db, toEveryone(), PER_DAY))

/** Takes that back, for an email that couldn't be sent. */
export const uncountConfirmation = async (db: Db, email: string) => {
  await uncountOne(db, toInbox(email))
  await uncountOne(db, toEveryone())
}

/**
 * Whether Sky waits for them to confirm their address. Not where no email can be sent, as in development, nor for
 * accounts from before this was asked. Google and Apple only join an account whose address is proven, so having one is enough.
 */
export async function mustConfirm(db: Db, userId: string): Promise<boolean> {
  if (!canSendEmail()) return false
  const [found] = await db.select({ isConfirmed: user.emailVerified, isAsked: user.mustConfirm }).from(user).where(eq(user.id, userId))
  if (!found || found.isConfirmed || !found.isAsked) return false
  const [other] = await db.select({ id: account.id }).from(account).where(and(eq(account.userId, userId), ne(account.providerId, "credential"))).limit(1)
  return !other
}

/** Sends the email again, to someone who's logged in. Safe to ask twice: someone who has confirmed gets nothing. */
export async function sendAgain(db: Db, auth: Auth, who: { id: string; email: string }, request: Request) {
  if (!(await mustConfirm(db, who.id))) return
  await askedAgain(db, who.id)
  // Said here, as the one who asks is the one who gets it. Counted where it's sent.
  if ((await countOf(db, toInbox(who.email))) >= PER_INBOX || (await countOf(db, toEveryone())) >= PER_DAY) throw new ApiFailure("limit_reached", TOO_MANY)
  try {
    // With the request, as in development the link goes by the address that was asked for.
    await auth.api.sendVerificationEmail({ body: { email: who.email }, headers: request.headers, request })
  } catch (e) {
    console.error("confirm:", forLog(e))
    throw new ApiFailure("unavailable", NOT_NOW)
  }
}
