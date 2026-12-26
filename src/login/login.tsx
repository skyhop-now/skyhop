import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { LoginForm } from "@/components/login-form"
import { getConfig } from "@/lib/api"
import { authClient } from "@/lib/auth-client"
import { cn } from "@/lib/utils"
import type { Config } from "@shared/api"
import { ConfirmPanel } from "./confirm-panel"
import { ForgotForm, ResetForm } from "./password-forms"
import { keepStarter, readStarter } from "@/lib/starter"
import { enterApp, keepPurchase, readPurchase } from "@/lib/purchase"
import { inviteFrom, keepInvite, readInvite } from "@/lib/invite"
import { ApiRequestError, errorText, lookAtCode } from "@/lib/api"
import type { Invitation } from "@shared/api"
import { DaySky, SunsetSky } from "./skies"
import { msg, t, useLang } from "@/lib/i18n"

const TITLES = { login: "Log In", signup: "Sign Up", forgot: "Forgot Password", reset: "New Password", confirm: "Confirm Email" } as const
type Mode = keyof typeof TITLES

const params = new URLSearchParams(location.search)
/** From the link in a password reset email. */
const resetToken = params.get("reset")
/** From the link in the email that confirms an address. */
const confirmToken = params.get("confirm")

/** Google and Apple come back here with ?error= when it didn't work. */
function readProblem() {
  const error = params.get("error")
  if (!error) return undefined
  if (error === "INVALID_TOKEN") return msg("This link has expired or was already used.")
  if (error === "access_denied" || error === "user_cancelled_authorize") return msg("Signing in was cancelled.")
  if (error === "account_not_linked") return msg("That email already has an account. Log in the way you did before.")
  return msg("Couldn't sign you in. Try again.")
}
const problem = readProblem()

function inviteNotice(preview: Invitation | null, problem?: string) {
  if (problem) return problem
  if (!preview) return undefined
  const host = preview.people[0]?.name
  const trip = preview.name
  if (trip && host) return t("You're invited to “{trip}” by {name}.", { trip, name: host })
  if (host) return t("You're invited by {name}.", { name: host })
  return t("You're invited to a trip.")
}
// Google and Apple come back without it, and it's still kept then. Coming here any other way starts afresh.
const starter = readStarter(params.get("to"))
if (starter || !params.has("error")) keepStarter(starter)
const purchase = readPurchase(params.get("plan"))
if (purchase || !params.has("error")) keepPurchase(purchase)
const fromUrl = readInvite(params.get("invite"))
if (fromUrl) keepInvite(fromUrl)
else if (!params.has("error") && !confirmToken && !resetToken) keepInvite(null)
const invite = fromUrl ?? (params.has("error") || confirmToken || resetToken ? inviteFrom(params) : null)
// Shown once, not again after a reload. The invite stays in the address so Google and Apple can come back to it.
if (problem) history.replaceState(null, "", location.pathname + (invite ? `?invite=${invite}` : "") + location.hash)

const watch = (changed: () => void) => {
  addEventListener("hashchange", changed)
  return () => removeEventListener("hashchange", changed)
}
const readMode = (): Mode => {
  const hash = location.hash.slice(1)
  if (hash === "signup" || hash === "forgot" || hash === "login") return hash
  return resetToken ? "reset" : confirmToken ? "confirm" : invite ? "signup" : "login"
}

/**
 * Log in on the left beside a blue sky, sign up on the right beside a sunset. The skies stay put, each in its own
 * half: the form slides across in front, covering one and uncovering the other. On phones the sky is above the form.
 */
export function Login() {
  // Part of the address, so Back returns to the other form.
  const asked = useSyncExternalStore(watch, readMode)
  const lang = useLang()
  const [config, setConfig] = useState<Config | null>(null)
  const [email, setEmail] = useState("")
  const [changed, setChanged] = useState(false)
  const [preview, setPreview] = useState<Invitation | null>(null)
  const [inviteProblem, setInviteProblem] = useState<string>()
  const [inviteHeld, setInviteHeld] = useState(false)
  const mode = asked === "forgot" && !config?.passwordReset ? "login" : asked
  const signup = mode === "signup"
  const panel = useRef<HTMLDivElement>(null)
  const before = useRef(mode)
  useEffect(() => {
    document.title = `${t(TITLES[mode])} - SkyHop`
  }, [mode, lang])
  useEffect(() => {
    if (before.current === mode) return
    before.current = mode
    // Carry on from the new form. Its title rather than a field, which would open a phone's keyboard.
    panel.current?.querySelector<HTMLElement>("form:not([inert] *) h1")?.focus({ preventScroll: true })
  }, [mode])

  useEffect(() => {
    getConfig().then(setConfig, () => {}) // Without it, the buttons ask again when they're used.
    if (invite) {
      lookAtCode(invite).then(setPreview, (e: unknown) => {
        const held = e instanceof ApiRequestError && (e.status === 0 || e.status === 429)
        setInviteHeld(held)
        setInviteProblem(e instanceof ApiRequestError && e.status === 429 ? t("Too many invite lookups right now. You can still continue, and we'll try the invite again afterwards.") : e instanceof ApiRequestError ? errorText(e) : t("This invite has expired or was taken back."))
        if (!held) keepInvite(null)
      })
    }
    // Already signed in. Someone with a link from an email still gets to use it.
    if (!resetToken && !confirmToken) authClient.getSession().then(({ data }) => data && enterApp(), () => {})
    // Back from Google or the planner shows this page as it was left, still busy.
    const restored = (e: PageTransitionEvent) => e.persisted && location.reload()
    addEventListener("pageshow", restored)
    return () => removeEventListener("pageshow", restored)
  }, [])

  const forms: Partial<Record<Mode, React.ReactNode>> = {
    login: (
      <LoginForm
        mode="login"
        config={config}
        email={email}
        onEmailChange={setEmail}
        notice={changed ? t("Your password is changed. Log in with the new one.") : inviteNotice(preview, inviteProblem)}
        problem={problem && t(problem)}
        onContinue={enterApp}
        invited={!!invite && (!inviteProblem || inviteHeld)}
      />
    ),
    signup: (
      <LoginForm
        mode="signup"
        config={config}
        email={email}
        onEmailChange={setEmail}
        notice={inviteNotice(preview, inviteProblem)}
        onContinue={enterApp}
        invited={!!invite && (!inviteProblem || inviteHeld)}
      />
    ),
    forgot: config?.passwordReset && <ForgotForm email={email} onEmailChange={setEmail} />,
    confirm: confirmToken && <ConfirmPanel token={confirmToken} />,
    reset: resetToken && (
      <ResetForm
        token={resetToken}
        onDone={() => {
          setChanged(true)
          location.replace("#login")
        }}
      />
    ),
  }

  return (
    <div className="relative isolate min-h-svh overflow-x-clip bg-background">
      <DaySky shown={!signup} />
      <SunsetSky shown={signup} />
      <main
        ref={panel}
        className={cn(
          "auth-slide relative flex min-h-svh flex-col gap-4 p-6 md:p-10 lg:w-1/2 lg:bg-background lg:shadow-2xl lg:shadow-black/20",
          signup && "lg:translate-x-full",
        )}
      >
        <a href="/" className="flex items-center gap-2 self-center font-semibold tracking-tight max-lg:text-white max-lg:text-shadow-sm lg:self-start">
          <img src="/app-icon.svg" alt="" width={28} height={28} /> SkyHop
        </a>
        <div className="grid flex-1 items-center justify-items-center max-lg:pt-24">
          {(Object.keys(forms) as Mode[]).map((m) => (
            <div
              key={m}
              inert={m !== mode}
              className={cn(
                "col-start-1 row-start-1 w-full max-w-xs transition-opacity motion-reduce:transition-none",
                // The old form is gone before the new one shows, so they never overlap.
                m === mode ? "opacity-100 delay-150 duration-250 ease-out" : "opacity-0 duration-150 ease-out",
              )}
            >
              {forms[m]}
            </div>
          ))}
        </div>
      </main>
    </div>
  )
}
