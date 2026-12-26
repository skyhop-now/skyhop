/** The prices the site shows, from the one place they are written. Polar is what people are charged. */
import { readFile } from "node:fs/promises"
import { expect, test } from "vitest"
import { PRICES, TRIP_PASS_DAYS } from "../shared/prices.js"

test("Plus and Premium cost what was approved, and a year is ten months", () => {
  expect(PRICES.plus).toEqual({ month: 24.99, year: 249.9 })
  expect(PRICES.premium).toEqual({ month: 39.99, year: 399.9 })
  expect(PRICES.plus.year).toBe(Math.round(PRICES.plus.month * 10 * 100) / 100)
  expect(PRICES.premium.year).toBe(Math.round(PRICES.premium.month * 10 * 100) / 100)
  expect(PRICES.tripPass).toBe(29)
  expect(TRIP_PASS_DAYS).toBe(30)
  // The pricing page shows a year as a monthly amount. 399.90 / 12 is 33.325, which must show as $33.33.
  expect(Math.round((PRICES.plus.year * 100) / 12) / 100).toBe(20.83)
  expect(Math.round((PRICES.premium.year * 100) / 12) / 100).toBe(33.33)
})

test("the old amounts aren't left in the pages, docs or the pricing code", async () => {
  const files = ["src/landing/pricing.tsx", "docs/deploy.md", "docs/guide.md", "docs/api.md", "terms.html", "privacy.html", "CLAUDE.md"]
  const stale = /(?:59\.99|599\.90|\$59)/
  for (const file of files) expect(await readFile(file, "utf8"), file).not.toMatch(stale)
})

test("the pass stays off the pages people read until it is for sale", async () => {
  for (const file of ["privacy.html", "terms.html", "docs/guide.md"]) {
    expect(await readFile(file, "utf8"), file).not.toMatch(/Trip Pass|one-time pass|Pase de viaje|行程通行證/)
  }
})
