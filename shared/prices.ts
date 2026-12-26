/**
 * What the site shows for each plan, in US dollars. Polar is what people are actually charged: keep its products the same.
 * A year is ten months, so paying yearly is two months free.
 */
export const PRICES = {
  plus: { month: 24.99, year: 249.9 },
  premium: { month: 39.99, year: 399.9 },
  /** Plus for 30 days, paid once. Hidden until Polar has the product. */
  tripPass: 29,
} as const

/** How long a Trip Pass lasts, from when it was bought. A second one starts from then, or from when the first ends, whichever is later. */
export const TRIP_PASS_DAYS = 30
