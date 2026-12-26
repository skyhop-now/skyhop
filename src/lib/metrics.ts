import { useSyncExternalStore } from "react"
import type { CaptureResult, PostHog, PostHogConfig } from "posthog-js"
import type { Config, Me } from "@shared/api"
import { getConfig } from "./api"
import { cleanUrl, nameOfChange } from "./metrics-names"

// How people use SkyHop, counted with PostHog. In the planner and the login page nothing they typed or see is sent, and
// the map and the chat are left out altogether. Where the law wants it, nothing starts before they say yes.

const HOST = "https://eu.i.posthog.com"
/** A cookie, so that the server follows it too: see server/metrics.ts. */
const COOKIE = "skyhop-metrics"
const YEAR = 365 * 86_400
type Choice = "yes" | "no"
type State = {
  /** Whether anything is counted on this site at all. */
  on: boolean
  /** They still have to say yes or no. */
  asking: boolean
  allowed: boolean
}

let state: State = { on: false, asking: false, allowed: false }
const listeners = new Set<() => void>()
function change(next: Partial<State>) {
  state = { ...state, ...next }
  listeners.forEach((changed) => changed())
}
const listen = (changed: () => void) => {
  listeners.add(changed)
  return () => void listeners.delete(changed)
}
export const useMetrics = () => useSyncExternalStore(listen, () => state)

const readChoice = () => (/(?:^|;\s*)skyhop-metrics=(yes|no)/.exec(document.cookie)?.[1] ?? null) as Choice | null
const browserSaysNo = () => (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true

/** What happened before PostHog was there. Null once it's known that nothing is counted. */
let waiting: ((posthog: PostHog) => void)[] | null = []
let posthog: PostHog | null = null
let started = false
let isPrivatePage = true
const FULL = { autocapture: true, disable_session_recording: false }
const withPostHog = (run: (posthog: PostHog) => void) => (posthog ? run(posthog) : void (waiting && waiting.length < 100 && waiting.push(run)))

/** Every address in it, however deep: recordings have theirs far down. */
function clean(value: unknown): unknown {
  if (typeof value === "string") return value.length < 5000 ? cleanUrl(value) : value
  if (Array.isArray(value)) return value.map(clean)
  // Only plain objects: anything else holds no address.
  if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([name, inside]) => [cleanUrl(name), clean(inside)]))
  return value
}
const cleanEvent = (event: CaptureResult | null) => event && (clean(event) as CaptureResult)

const LOOKS = /^(class|style|id|type|role|rel|dir|lang|width|height|hidden|disabled|open|inert|checked|data-(slot|state|side|align|orientation|variant|size|sidebar|collapsible))$/
/** Recordings of the planner only get what decides how it looks. Names of places are also in hover texts, labels and links. */
function maskAttribute(name: string, value: string, element?: Element) {
  const isLook = LOOKS.test(name) || (element?.tagName === "LINK" && name === "href") || (element instanceof SVGElement && !/^(aria-|data-|title|(xlink:)?href)/.test(name))
  if (!isLook) return value === "" || value === "true" || value === "false" ? value : "*"
  return name === "style" && value.includes("url(") ? "" : value
}

const settings = (isPrivate: boolean, allowed: boolean): Partial<PostHogConfig> => ({
  api_host: HOST,
  ui_host: "https://eu.posthog.com",
  defaults: "2026-08-30",
  person_profiles: "identified_only",
  cross_subdomain_cookie: false,
  before_send: cleanEvent,
  capture_exceptions: true,
  // We have none, and asking for them sends the address people came from as it is.
  advanced_disable_feature_flags: true,
  capture_performance: { web_vitals: true },
  mask_all_text: isPrivate,
  mask_all_element_attributes: isPrivate,
  session_recording: {
    maskAllInputs: true,
    ...(isPrivate && { maskTextSelector: "*", maskAttributeFn: maskAttribute }),
    // Maps, chats, photos of places and people.
    blockSelector: `.ph-no-capture, .map-chat, .leaflet-container, .gm-style${isPrivate ? ", img, canvas" : ""}`,
    maskCapturedNetworkRequestFn: (request) => ({ ...request, name: request.name && cleanUrl(request.name), requestBody: undefined, responseBody: undefined, requestHeaders: undefined, responseHeaders: undefined }),
  },
  // After a no, only that a page was opened: without cookies, and without knowing it's the same person tomorrow.
  ...(!allowed && { cookieless_mode: "always", autocapture: false, capture_heatmaps: false, capture_dead_clicks: false, capture_exceptions: false, capture_performance: false, disable_session_recording: true, disable_surveys: true }),
})

/** `isPrivate` is for pages that show what's someone's own. */
export async function startMetrics(isPrivate: boolean) {
  isPrivatePage = isPrivate
  // A link from a password email opens the account, so that page stays out of it. One that confirms an address has it inside.
  const from = new URLSearchParams(location.search)
  const metrics = from.has("reset") || from.has("confirm") ? null : await getConfig().then((c: Config) => c.metrics, () => null)
  if (!metrics) return void (waiting = null)
  const choice = readChoice() ?? (browserSaysNo() ? "no" : metrics.askFirst ? null : "yes")
  change({ on: true, asking: !choice, allowed: choice === "yes" })
  if (!choice) return
  started = true
  try {
    const { default: loaded } = await import("posthog-js")
    loaded.init(metrics.key, settings(isPrivate, choice === "yes"))
    if (choice === "yes") {
      posthog = loaded
      waiting?.forEach((run) => run(loaded))
    }
  } catch {
    // Blocked, or offline.
  }
  waiting = null
}

/**
 * A no works at once. A yes after a no may only count from the next visit: PostHog starts once per page, and loading the
 * page again would lose a trip that isn't saved.
 */
export function chooseMetrics(choice: Choice) {
  document.cookie = `${COOKIE}=${choice}; path=/; max-age=${YEAR}; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`
  change({ asking: false, allowed: choice === "yes" })
  if (posthog) {
    if (choice === "yes") posthog.set_config({ ...FULL, persistence: "localStorage+cookie", before_send: cleanEvent })
    else {
      posthog.stopSessionRecording()
      // In memory, or it would put its cookies back.
      posthog.set_config({ autocapture: false, disable_session_recording: true, persistence: "memory", before_send: () => null })
      posthog.reset()
    }
  }
  if (choice === "no") {
    for (const key of Object.keys(localStorage)) if (key.startsWith("ph_")) localStorage.removeItem(key)
    for (const name of document.cookie.split("; ").map((c) => c.split("=")[0])) if (name.startsWith("ph_")) document.cookie = `${name}=; path=/; max-age=0`
  } else if (!started) void startMetrics(isPrivatePage)
}

export const askAgain = () => change({ asking: true })

type Value = string | number | boolean
export const count = (event: string, properties?: Record<string, Value>) => withPostHog((p) => p.capture(event, properties))

/** Joins what they did before logging in to a code for them. Never a name or an address. */
export const thisIs = ({ code, access }: Pick<Me, "code" | "access">) => code && withPostHog((p) => p.identify(code, { plan: access.plan ?? "none" }))
export const nobody = () => posthog?.reset()

export function countChange(method: string, path: string) {
  const name = nameOfChange(method, path)
  if (name) count(name)
}
