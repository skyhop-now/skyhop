import { afterEach, describe, expect, test, vi } from "vitest"
import { countConfirmMail, countResetMail, emailBudget } from "../server/email-budget.js"
import { countOf, today } from "../server/usage.js"
import { makeDb } from "./helpers.js"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("the day's email budget", () => {
  test("defaults to 100 emails, with 70 for confirmations", () => {
    expect(emailBudget()).toEqual({ total: 100, confirmMax: 70, reserved: 30 })
  })

  test("reads whole numbers from the environment, and ignores a bad value", () => {
    vi.stubEnv("SKYHOP_EMAIL_PER_DAY", "50")
    vi.stubEnv("SKYHOP_EMAIL_CONFIRM_SHARE", "40")
    expect(emailBudget()).toEqual({ total: 50, confirmMax: 20, reserved: 30 })
    vi.stubEnv("SKYHOP_EMAIL_PER_DAY", "nope")
    vi.stubEnv("SKYHOP_EMAIL_CONFIRM_SHARE", "100")
    expect(emailBudget()).toEqual({ total: 100, confirmMax: 70, reserved: 30 })
  })

  test("lets confirmations use their share, then only resets until the total", async () => {
    vi.stubEnv("SKYHOP_EMAIL_PER_DAY", "10")
    vi.stubEnv("SKYHOP_EMAIL_CONFIRM_SHARE", "70")
    const db = await makeDb()
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    for (let i = 0; i < 7; i++) expect(await countConfirmMail(db)).toBe(true)
    expect(await countConfirmMail(db)).toBe(false)
    for (let i = 0; i < 3; i++) expect(await countResetMail(db)).toBe(true)
    expect(await countResetMail(db)).toBe(false)
    expect(await countOf(db, { key: "email-confirm", period: today() })).toBe(7)
    expect(await countOf(db, { key: "email-everyone", period: today() })).toBe(10)
    quiet.mockRestore()
  })
})
