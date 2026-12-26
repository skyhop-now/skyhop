/**
 * Free used to keep trips in the page's memory, and only wrote them down while it reloaded, for the next page to pick
 * up. A page from then can still hand them over, once: see `moveHeld` in sync.ts. Nothing is kept here any more.
 */

const HANDOFF_KEY = "skyhop:handoff"
/** Long enough for a slow reload. After that, the page was closed. */
const HANDOFF_MS = 60_000

/** What the page before this one handed over, if it just did. It's gone from the browser after this. */
export function heldBefore(): [string, string][] {
  try {
    const { at, items } = JSON.parse(sessionStorage.getItem(HANDOFF_KEY) ?? "null") as { at: number; items: [string, string][] }
    return Math.abs(Date.now() - at) < HANDOFF_MS ? items : []
  } catch {
    return [] // nothing there, or unreadable
  } finally {
    sessionStorage.removeItem(HANDOFF_KEY)
  }
}
