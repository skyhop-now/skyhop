import { and, eq, ne } from "drizzle-orm"
import type { Auth } from "./auth.js"
import type { Db } from "./db/client.js"
import { account, user } from "./db/schema.js"
import { canSendEmail } from "./email.js"
import { confirmMailFull, countConfirmMail, uncountConfirmMail } from "./email-budget.js"
import { ApiFailure, forLog } from "./http.js"
import { countOf, countOne, dailyLimit, inbox, scrambled, today, uncountOne } from "./usage.js"

/**
 * Confirming an email address. Signing up and planning never wait for it: only Sky does, for people who don't pay, as
 * each of its answers costs money and an address is otherwise free to make up. Better Auth makes and checks the link.
 */

/** How long a link works, in seconds. */
export const CONFIRM_FOR = 60 * 60 * 24
/** Confirmation emails to one inbox in a day, signing up included. An account can be made with anyone's address. */
const PER_INBOX = 5

const TOO_MANY = "That's enough emails for one day. Check your spam folder, or try again tomorrow."
const TRY_LATER = "Couldn't send the confirmation email. Try again later."
const NOT_NOW = "Couldn't send the email. Try again in a minute."

const toInbox = (email: string) => ({ key: `confirm:${scrambled("inbox", inbox(email))}`, period: today() })
const askedAgain = dailyLimit("confirm", PER_INBOX, TOO_MANY)

/** Thrown when today's confirmation share, or the day's total, is used up. Asking again shows TRY_LATER. */
export class ConfirmBudgetUsed extends Error {
  constructor() {
    super("confirmation budget used up")
    this.name = "ConfirmBudgetUsed"
  }
}

/** Counts one more email to this address, unless that's too many. The inbox first, so one address can't use up everyone's. */
export async function countConfirmation(db: Db, email: string): Promise<"ok" | "inbox" | "budget"> {
  if (!(await countOne(db, toInbox(email), PER_INBOX))) return "inbox"
  if (await countConfirmMail(db)) return "ok"
  // Nothing went out, so this try doesn't use up the inbox's few for the day.
  await uncountOne(db, toInbox(email))
  return "budget"
}

/** Takes that back, for an email that couldn't be sent. */
export const uncountConfirmation = async (db: Db, email: string) => {
  await uncountOne(db, toInbox(email))
  await uncountConfirmMail(db)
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
  // Said here, as the one who asks is the one who gets it. Counted where it's sent.
  if ((await countOf(db, toInbox(who.email))) >= PER_INBOX) throw new ApiFailure("limit_reached", TOO_MANY)
  if (await confirmMailFull(db)) {
    console.error("email: confirmation budget used up")
    throw new ApiFailure("limit_reached", TRY_LATER)
  }
  await askedAgain(db, who.id)
  try {
    // With the request, as in development the link goes by the address that was asked for.
    await auth.api.sendVerificationEmail({ body: { email: who.email }, headers: request.headers, request })
  } catch (e) {
    if (e instanceof ConfirmBudgetUsed || (e instanceof Error && e.cause instanceof ConfirmBudgetUsed)) throw new ApiFailure("limit_reached", TRY_LATER)
    console.error("confirm:", forLog(e))
    throw new ApiFailure("unavailable", NOT_NOW)
  }
}
