/** The reset instant, in the browser's time zone and language. Never a bare UTC date. Apart so tests can run it. */
export function formatReset(iso: string, locale = dateLocale(), timeZone?: string) {
  return new Date(iso).toLocaleString(locale, { dateStyle: "long", timeStyle: "short", ...(timeZone && { timeZone }) })
}

/** Sky's cap answer carries the UTC instant. Show it in the person's own time zone. */
export function withLocalReset(text: string, resets: string | undefined, locale = dateLocale()) {
  if (!resets || !text.includes(resets)) return text
  return text.split(resets).join(formatReset(resets, locale))
}

function dateLocale() {
  const lang = typeof localStorage !== "undefined" ? localStorage.getItem("skyhop:language") : null
  if (lang === "zh") return "zh-TW"
  if (lang === "es") return "es"
  return typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US"
}
