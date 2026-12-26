import type { Access, ApiError, Config, CreateItinerary, ErrorCode, FoundPerson, FullItinerary, InvitationList, ItineraryList, ItineraryVersion, JoinCode, LiveTicket, LookedUp, Me, MemberList, PageLink, StartCheckout, UpdateMe, UpdateSettings, Whom } from "@shared/api"
import type { z } from "zod"
import { getLang, msg, t, tr, type Message } from "./i18n"

/** `status` is 0 when the server couldn't be reached. `message` can be shown to people. */
export class ApiRequestError extends Error {
  readonly status: number
  readonly code: ErrorCode
  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
    this.name = "ApiRequestError"
    this.status = status
    this.code = code
  }
}

/** The server explains itself in English. In another language, its code says enough. */
const BY_CODE: Record<ErrorCode, Message> = {
  bad_request: "Something in it can't be saved.",
  unauthorized: "Log in to continue.",
  forbidden: "You can't do that here.",
  not_found: "It isn't there any more.",
  conflict: "It was changed somewhere else.",
  too_large: "That's too big to save.",
  limit_reached: "There's no room for more.",
  too_many: "Too many tries just now. Try again in a minute.",
  plan_required: "You need Plus or Premium for this.",
  unconfirmed: "Confirm your email address to ask Sky.",
  unavailable: "SkyHop isn't answering. Try again in a minute.",
  internal: "Something went wrong on our side. Try again.",
}

/** What to tell someone about an error, in their language. */
export function errorText(error: unknown): string {
  const { message } = error as Error
  const text = tr(message)
  return error instanceof ApiRequestError && getLang() !== "en" && text === message ? t(BY_CODE[error.code] ?? BY_CODE.internal) : text
}

const TIMEOUT_MS = 30_000
export const unreachable = () => new ApiRequestError(0, "unavailable", msg("Couldn't reach SkyHop. Check your connection and try again."))

/** Calls an endpoint in docs/api.md. A Blob is sent as it is, anything else as JSON. */
export async function request<T = void>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  let text: string
  try {
    res = await fetch(`/api${path}`, {
      method,
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
      headers: body === undefined ? undefined : { "Content-Type": body instanceof Blob ? body.type : "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 204) return undefined as T
    text = await res.text()
  } catch {
    throw unreachable()
  }
  if (!res.ok) throw failureOf(res.status, text)
  try {
    return JSON.parse(text) as T
  } catch {
    // Not from our server but something in front of it, like a hotel's Wi-Fi login page: nothing was saved.
    throw unreachable()
  }
}

/** What went wrong, from an answer that isn't OK. */
export function failureOf(status: number, text: string): ApiRequestError {
  let error: ApiError["error"] | undefined
  try {
    error = (JSON.parse(text) as Partial<ApiError> | null)?.error
  } catch {
    // Not from our server either.
    if (status === 413) return new ApiRequestError(413, "too_large", msg("That's too big to save."))
    if (status === 401) return new ApiRequestError(401, "unauthorized", msg("Log in to continue."))
    if (status >= 429) return new ApiRequestError(status, "unavailable", msg("SkyHop isn't answering. Try again in a minute."))
    return unreachable()
  }
  return new ApiRequestError(status, error?.code ?? "internal", error?.message ?? msg("Something went wrong on our side. Try again."))
}

export const getConfig = () => request<Config>("GET", "/config")

/** Polar's page to pay for a plan, or to change the one they pay for already. */
export const startCheckout = (body: z.input<typeof StartCheckout>) => request<PageLink>("POST", "/payments/checkout", body)
export const openPortal = () => request<PageLink>("POST", "/payments/portal")
/** Asks Polar what they pay for now, without waiting for its message to the server. */
export const checkPlan = () => request<Access>("POST", "/payments/check")

/** Sends the email to confirm their address again. */
export const sendConfirmation = () => request("POST", "/me/confirmation")
/** Written when the link in that email worked, so that a planner open in another tab finds out. */
export const CONFIRMED_KEY = "skyhop:confirmed"

export const getMe = () => request<Me>("GET", "/me")
export const updateMe = (patch: z.input<typeof UpdateMe>) => request<Me>("PATCH", "/me", patch)
export const updateSettings = (patch: z.input<typeof UpdateSettings>) => request<Me["settings"]>("PATCH", "/me/settings", patch)
/** Shrink the picture first: see LIMITS.avatarBytes and AVATAR_TYPES. */
export const uploadAvatar = (picture: Blob) => request<{ image: string }>("PUT", "/me/avatar", picture)
export const deleteAvatar = () => request("DELETE", "/me/avatar")

export const getInvitations = () => request<InvitationList>("GET", "/invitations")
export const getInvitationsLive = () => request<LiveTicket>("GET", "/invitations/live")
/** Whose account has this email address, if anyone's. */
export const findPerson = (whom: Whom) => request<FoundPerson>("POST", "/invitations/find", whom)
export const sendInvitation = (itineraryId: string, whom: Whom) => request("POST", "/invitations", { itineraryId, ...whom })
/** The open code for an itinerary, or a new one. */
export const makeCode = (itineraryId: string) => request<JoinCode>("POST", "/invitations/code", { itineraryId })
export async function lookAtCode(code: string) {
  const { invitation } = await request<LookedUp>("POST", "/invitations/code/look", { code })
  if (!invitation) throw new ApiRequestError(404, "not_found", msg("This invite has expired or was taken back."))
  return invitation
}
export const joinWithCode = (code: string) => request("POST", "/invitations/code/join", { code })
export const declineInvitation = (id: string) => request("DELETE", `/invitations/${id}`)
export const acceptInvitation = (id: string) => request("POST", `/invitations/${id}/accept`)

/** Says that they have this itinerary open, and answers with everyone in it. */
export const getVersion = (id: string) => request<ItineraryVersion>("GET", `/itineraries/${id}/version`)
export const getLive = (id: string) => request<LiveTicket>("GET", `/itineraries/${id}/live`)
export const removePeople = (id: string) => request("DELETE", `/itineraries/${id}/people`)
export const sayHere = (id: string) => request<MemberList>("POST", `/itineraries/${id}/here`)

export const getItineraries = () => request<ItineraryList>("GET", "/itineraries")
export const getItinerary = (id: string) => request<FullItinerary>("GET", `/itineraries/${id}`)
export const createItinerary = (body: z.input<typeof CreateItinerary>) => request<FullItinerary>("POST", "/itineraries", body)
