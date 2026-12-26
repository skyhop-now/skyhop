/** The reset instant is shown in the person's own time zone, never as a bare UTC date. */
import { expect, test } from "vitest"
import { formatReset, withLocalReset } from "../src/lib/fair-use.js"

const RESET = "2027-01-01T00:00:00.000Z"

test("formats the reset instant in the given time zone, not as YYYY-MM-DD", () => {
  expect(formatReset(RESET, "en-US", "UTC")).toMatch(/January 1, 2027/)
  expect(formatReset(RESET, "en-US", "America/Los_Angeles")).toMatch(/December 31, 2026/)
  expect(formatReset(RESET, "zh-TW", "Asia/Taipei")).toMatch(/2027/)
  expect(formatReset(RESET, "en-US", "UTC")).not.toBe("2027-01-01")
})

test("replaces the UTC instant in Sky's cap answer", () => {
  const said = `You've reached this month's fair-use limit for Sky. It starts again on ${RESET}. You can keep planning on the map until then.`
  const shown = withLocalReset(said, RESET)
  expect(shown).not.toContain(RESET)
  expect(shown).toMatch(/fair-use limit/)
})
