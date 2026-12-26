import { useSyncExternalStore } from "react"
import type { Invitation } from "@shared/api"
import { declineInvitation, getInvitations, getInvitationsLive } from "./api"
import { keepUp } from "./live"

const NONE: Invitation[] = []

let waiting = NONE
const listeners = new Set<() => void>()
const listen = (changed: () => void) => {
  listeners.add(changed)
  return () => void listeners.delete(changed)
}
function set(next: Invitation[]) {
  waiting = next
  listeners.forEach((changed) => changed())
}

/** Itineraries someone is invited to and hasn't joined yet. */
export const useInvitations = () => useSyncExternalStore(listen, () => waiting)

/** Not shown any more once it's accepted. */
export const dropInvitation = (id: string) => set(waiting.filter((i) => i.id !== id))

/** Gone at once. Throws when it couldn't be declined, and then it's back. */
export async function decline(id: string) {
  dropInvitation(id)
  try {
    await declineInvitation(id)
  } catch (e) {
    void look()
    throw e
  }
}

/** False when the server can't be reached. */
async function look() {
  const found = await getInvitations().catch(() => null) // offline: next time
  if (found) set(found.invitations)
  return !!found
}

/** Shows a new one within a few seconds, or at once for those who hear it. Returns how to stop. */
export const followInvitations = () => keepUp(look, getInvitationsLive)
