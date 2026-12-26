/**
 * Switches to turn Sky or Google Maps off in a hurry, for example when costs run away: SKY_DISABLED and MAPS_DISABLED.
 * Both are off unless set to on, true, yes or 1, so a missing or mistyped value never turns anything off.
 * They're read on every request, but Vercel only gives a deployment the settings it was built with: after changing one, redeploy.
 */
const isOn = (value: string | undefined) => ["on", "true", "yes", "1"].includes((value ?? "").trim().toLowerCase())

/** Sky answers nothing, and no question is counted. */
export const skyDisabled = () => isOn(process.env.SKY_DISABLED)

/** Browsers use the OpenStreetMap map and search, and don't look places up on Google. */
export const mapsDisabled = () => isOn(process.env.MAPS_DISABLED)

/** Said to someone who asks Sky while it's off. The browser shows it in their language (src/lib/zh.ts, src/lib/es.ts). */
export const SKY_OFF = "Sky is temporarily unavailable. Try again later."
