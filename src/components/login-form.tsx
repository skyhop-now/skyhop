import { useEffect, useId, useRef, useState } from "react"
import { LoaderCircleIcon } from "lucide-react"
import { AppleLogo, GoogleLogo } from "@/components/logos"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { getConfig } from "@/lib/api"
import { authClient, failureOf, failureText, MAX_PASSWORD, MIN_PASSWORD, type AuthFailure } from "@/lib/auth-client"
import { cn } from "@/lib/utils"
import type { Config } from "@shared/api"
import { t } from "@/lib/i18n"
import { keptInvite } from "@/lib/invite"

const TEXT = {
  login: {
    title: "Welcome Back",
    intro: "Log in to pick up your trip.",
    question: "Don't have an account?",
    other: "Sign Up",
    href: "#signup",
  },
  signup: {
    title: "Create Your Account",
    intro: "Plan your trip with AI",
    question: "Already have an account?",
    other: "Log In",
    href: "#login",
  },
} as const

export type Errors = Partial<Record<"name" | "email" | "password" | "form", React.ReactNode>>

export const checkEmail = (email: string) =>
  !email.trim() ? t("Enter your email.") : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ? undefined : t("This doesn't look like an email address.")
export const checkNewPassword = (password: string) =>
  password.length < MIN_PASSWORD
    ? t("Use at least {n} characters.", { n: MIN_PASSWORD })
    : password.length > MAX_PASSWORD
      ? t("Use {n} characters or fewer.", { n: MAX_PASSWORD })
      : undefined

/** What a form is doing and what's wrong with it. `run` ignores a second submit, and moves to the first bad field. */
export function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<Errors>({})
  const form = useRef<HTMLFormElement>(null)
  const running = useRef(false)
  const jump = useRef(false)
  useEffect(() => {
    if (!jump.current) return
    jump.current = false
    form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus()
  }, [errors])
  const show = (found: Errors) => {
    jump.current = true
    setErrors(found)
    return Object.values(found).some(Boolean)
  }
  /** `action` answers with what went wrong, or null when it worked and the page is about to change. */
  const run = async (found: Errors, action: () => Promise<Errors | null>) => {
    if (running.current || show(found)) return
    running.current = true
    setBusy(true)
    const failed = await action()
    if (failed) show(failed)
    running.current = false
    setBusy(false)
  }
  /** Typing again takes the message away, without moving the focus. */
  const clear = (name: keyof Errors) => setErrors((e) => (e[name] || e.form ? { ...e, [name]: undefined, form: undefined } : e))
  return { form, busy, errors, run, clear }
}

export function TextField({
  label,
  aside,
  error,
  ...props
}: Omit<React.ComponentProps<typeof Input>, "id"> & { label: string; aside?: React.ReactNode; error?: React.ReactNode }) {
  const id = useId()
  return (
    <Field data-invalid={!!error}>
      <div className="flex items-center justify-between">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {aside}
      </div>
      <Input id={id} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} className="h-10" {...props} />
      <FieldError id={`${id}-error`} className="[&>a]:underline [&>a]:underline-offset-4">
        {error}
      </FieldError>
    </Field>
  )
}

/** Stays focusable while busy, so a keyboard doesn't lose its place. */
export function SubmitButton({ busy, className, children, ...props }: React.ComponentProps<typeof Button> & { busy: boolean }) {
  return (
    <Button type="submit" disabled={busy} focusableWhenDisabled className={cn("h-10 data-disabled:pointer-events-none data-disabled:opacity-60", className)} {...props}>
      {busy && <LoaderCircleIcon aria-hidden className="animate-spin" />}
      {children}
    </Button>
  )
}

export function FormTitle({ id, title, intro }: { id: string; title: string; intro: string }) {
  return (
    <div className="flex flex-col items-center gap-1 text-center">
      <h1 id={id} tabIndex={-1} className="text-2xl font-bold tracking-tight outline-none">
        {title}
      </h1>
      <p className="text-sm text-balance text-muted-foreground">{intro}</p>
    </div>
  )
}

const loginInstead = () => (
  <>
    {t("This email already has an account.")} <a href="#login">{t("Log In")}</a>
  </>
)

function explain(failure: AuthFailure): Errors {
  if (failure === "INVALID_EMAIL_OR_PASSWORD") return { password: t("That email and password don't match.") }
  if (failure.startsWith("USER_ALREADY_EXISTS")) return { email: loginInstead() }
  if (failure === "INVALID_EMAIL") return { email: t("This doesn't look like an email address.") }
  if (failure === "PASSWORD_TOO_SHORT") return { password: checkNewPassword("") }
  if (failure === "PASSWORD_TOO_LONG") return { password: t("Use {n} characters or fewer.", { n: MAX_PASSWORD }) }
  return { form: failureText(failure) }
}

/** Built on shadcn's login-02. The email is kept outside so it's still there on the other form. */
export function LoginForm({
  mode,
  config,
  email,
  onEmailChange,
  notice,
  problem,
  onContinue,
  invited,
}: {
  mode: "login" | "signup"
  /** Null until it's loaded. */
  config: Config | null
  email: string
  onEmailChange: (email: string) => void
  /** Good news from the step before. */
  notice?: string
  /** What went wrong at Google or Apple. */
  problem?: string
  onContinue: () => void
  /** Signing up or in to join a trip from an invite link. */
  invited?: boolean
}) {
  const id = useId()
  const text = invited
    ? mode === "signup"
      ? { ...TEXT.signup, title: "Join This Trip" as const, intro: "Create an account to open the itinerary you were invited to." as const }
      : { ...TEXT.login, title: "Join This Trip" as const, intro: "Log in to open the itinerary you were invited to." as const }
    : TEXT[mode]
  const signup = mode === "signup"
  const [name, setName] = useState("")
  const [password, setPassword] = useState("")
  const { form, busy, errors, run, clear } = useSubmit()
  const [social, setSocial] = useState<{ busy?: "google" | "apple"; error?: string }>({ error: problem })
  const waiting = busy || !!social.busy

  const submit = () => {
    if (social.busy) return
    setSocial({})
    const found: Errors = {
      name: signup && !name.trim() ? t("Enter your name.") : undefined,
      email: checkEmail(email),
      password: signup ? checkNewPassword(password) : password ? undefined : t("Enter your password."),
    }
    void run(found, async () => {
      const who = { email: email.trim(), password }
      const failure = await failureOf(signup ? authClient.signUp.email({ ...who, name: name.trim() }) : authClient.signIn.email(who))
      if (failure) return explain(failure)
      onContinue()
      // Stay busy until the planner replaces this page.
      return new Promise<null>(() => {})
    })
  }

  const continueWith = async (provider: "google" | "apple") => {
    if (waiting) return
    const title = provider === "google" ? "Google" : "Apple"
    setSocial({ busy: provider })
    const known = config ?? (await getConfig().catch(() => null))
    if (known && !known[provider]) return setSocial({ error: t("{name} sign-in isn't set up yet.", { name: title }) })
    // When it works, Better Auth sends the browser to Google or Apple.
    const invite = keptInvite()
    const back = invite ? `/login?invite=${invite}` : "/app"
    const failed = invite ? `/login?invite=${invite}` : "/login"
    const failure = await failureOf(authClient.signIn.social({ provider, callbackURL: back, errorCallbackURL: failed }))
    if (failure) setSocial({ error: failure === "PROVIDER_NOT_FOUND" ? t("{name} sign-in isn't set up yet.", { name: title }) : failureText(failure) })
  }

  return (
    <form
      ref={form}
      noValidate
      aria-labelledby={`${id}-title`}
      aria-busy={waiting}
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <FieldGroup>
        <FormTitle id={`${id}-title`} title={t(text.title)} intro={t(text.intro)} />
        {notice && (
          <p role="status" className="text-center text-sm">
            {notice}
          </p>
        )}
        {signup && (
          <TextField
            label={t("Your Name")}
            name="name"
            autoComplete="name"
            maxLength={100}
            value={name}
            error={errors.name}
            onChange={(e) => {
              setName(e.target.value)
              clear("name")
            }}
          />
        )}
        <TextField
          label={t("Email")}
          name="email"
          type="email"
          autoComplete={signup ? "email" : "username"}
          placeholder="you@example.com"
          value={email}
          error={errors.email}
          onChange={(e) => {
            onEmailChange(e.target.value)
            clear("email")
          }}
        />
        <TextField
          label={t("Password")}
          name="password"
          type="password"
          autoComplete={signup ? "new-password" : "current-password"}
          value={password}
          error={errors.password}
          aside={
            !signup &&
            config?.passwordReset && (
              <a href="#forgot" className="text-sm leading-snug text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                {t("Forgot Password?")}
              </a>
            )
          }
          onChange={(e) => {
            setPassword(e.target.value)
            clear("password")
          }}
        />
        <Field>
          <SubmitButton busy={busy}>{t("Continue")}</SubmitButton>
          <FieldError className="text-center">{errors.form}</FieldError>
        </Field>
        <FieldSeparator className="*:data-[slot=field-separator-content]:bg-background">{t("or")}</FieldSeparator>
        <Field>
          <SubmitButton type="button" variant="outline" busy={social.busy === "google"} onClick={() => void continueWith("google")}>
            {social.busy !== "google" && <GoogleLogo />}
            {t("Continue With Google")}
          </SubmitButton>
          <SubmitButton type="button" variant="outline" busy={social.busy === "apple"} onClick={() => void continueWith("apple")}>
            {social.busy !== "apple" && <AppleLogo className="-mt-0.5" />}
            {t("Continue With Apple")}
          </SubmitButton>
          <FieldError className="text-center">{social.error}</FieldError>
        </Field>
        <FieldDescription className="text-center">
          {t(text.question)}{" "}
          <a href={text.href} className="font-medium text-foreground">
            {t(text.other)}
          </a>
        </FieldDescription>
      </FieldGroup>
    </form>
  )
}
