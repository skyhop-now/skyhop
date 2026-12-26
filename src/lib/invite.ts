import { CODE_CHARACTERS, CODE_LENGTH } from "../../shared/api"

// An invite link carries the trip's join code. It's kept in this browser while they sign up, which can lead past
// Google, Apple or the email that confirms their address. The server still checks the code: a trip id is never enough.

const KEY = "skyhop:invite"
const CODE = new RegExp(`^[${CODE_CHARACTERS}]{${CODE_LENGTH}}$`)

/** A join code, or null when it isn't one. */
export function readInvite(text: string | null | undefined) {
  const code = text?.trim().toUpperCase() ?? ""
  return CODE.test(code) ? code : null
}

/** The link the host shares. New people sign up from it; those with an account log in. */
export const inviteLink = (code: string) => `${location.origin}/login?invite=${code}#signup`

/** Kept while they sign up, including in another tab that opens the confirmation email. */
export function keepInvite(code: string | null) {
  try {
    if (code) localStorage.setItem(KEY, code)
    else localStorage.removeItem(KEY)
  } catch {
    // Private mode: the address still has it until they leave the login page.
  }
}

export const keptInvite = () => {
  try {
    return readInvite(localStorage.getItem(KEY))
  } catch {
    return null
  }
}

/** From the address, or from what was kept. */
export function inviteFrom(search: URLSearchParams) {
  return readInvite(search.get("invite")) ?? keptInvite()
}

/** Where to log in when the planner finds no session, keeping an invite that was in the address. */
export function loginWithInvite() {
  const invite = inviteFrom(new URLSearchParams(location.search))
  if (invite) keepInvite(invite)
  return invite ? `/login?invite=${invite}#signup` : "/login"
}
