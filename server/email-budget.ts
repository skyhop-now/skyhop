import type { Db } from "./db/client.js"
import { countOf, countOne, today, uncountOne } from "./usage.js"

/**
 * Resend's free plan sends about 100 emails a day, confirmations and password resets together.
 * Confirmations may use only a share of that, so a busy day of sign-ups still leaves room for resets.
 */

const DEFAULT_PER_DAY = 100
const DEFAULT_CONFIRM_SHARE = 70

const whole = (name: string, fallback: number, min: number, max: number) => {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

/** How many emails may go out today, and how many of those confirmations may use. */
export function emailBudget() {
  const total = whole("SKYHOP_EMAIL_PER_DAY", DEFAULT_PER_DAY, 1, 1_000_000)
  const share = whole("SKYHOP_EMAIL_CONFIRM_SHARE", DEFAULT_CONFIRM_SHARE, 1, 99)
  // Leave at least one for a password reset, unless the whole day's budget is 1.
  const confirmMax = total === 1 ? 0 : Math.min(Math.floor((total * share) / 100), total - 1)
  return { total, confirmMax, reserved: total - confirmMax }
}

const allMail = () => ({ key: "email-everyone", period: today() })
const confirmMail = () => ({ key: "email-confirm", period: today() })

/** countOne lets the first row through even when max is 0, so a max below 1 is refused here. */
const countUpTo = (db: Db, counter: { key: string; period: string }, max: number) => (max < 1 ? Promise.resolve(false) : countOne(db, counter, max))

/** Counts one confirmation against its share and the day's total. Inbox limits stay in confirm.ts. */
export async function countConfirmMail(db: Db): Promise<boolean> {
  const { total, confirmMax } = emailBudget()
  if (!(await countUpTo(db, confirmMail(), confirmMax))) {
    console.error("email: confirmation budget used up")
    return false
  }
  if (!(await countUpTo(db, allMail(), total))) {
    await uncountOne(db, confirmMail())
    console.error("email: daily email budget used up")
    return false
  }
  return true
}

/** Takes a confirmation back, for one that couldn't be sent. */
export async function uncountConfirmMail(db: Db) {
  await uncountOne(db, confirmMail())
  await uncountOne(db, allMail())
}

/** Whether another confirmation would go over today's share or the day's total. */
export async function confirmMailFull(db: Db) {
  const { total, confirmMax } = emailBudget()
  return (await countOf(db, confirmMail())) >= confirmMax || (await countOf(db, allMail())) >= total
}

/** Counts one password reset against the day's total. The reserved share is always there for these. */
export async function countResetMail(db: Db): Promise<boolean> {
  if (await countUpTo(db, allMail(), emailBudget().total)) return true
  console.error("email: daily email budget used up, password reset not sent")
  return false
}

export const uncountResetMail = (db: Db) => uncountOne(db, allMail())
