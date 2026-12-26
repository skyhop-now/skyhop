import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { ArrowLeftIcon, CheckIcon, CopyIcon, LogOutIcon } from "lucide-react"
import { toast } from "sonner"
import { Choice } from "@/components/choice"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { DeleteAccountDialog } from "@/components/delete-account-dialog"
import { HotkeyRow } from "@/components/hotkey-row"
import { ProfileSky } from "@/components/profile-sky"
import { ThemeChoice } from "@/components/theme-choice"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { UserAvatar } from "@/components/user-avatar"
import { changeUser, useUser } from "@/hooks/use-user"
import { ApiRequestError, deleteAvatar, errorText, openPortal, updateMe, uploadAvatar } from "@/lib/api"
import { authClient, failureOf, failureText } from "@/lib/auth-client"
import { avatarImage } from "@/lib/avatar-image"
import { usesGoogle } from "@/lib/google"
import { locale, t, tr, useLang } from "@/lib/i18n"
import { chooseLang, useAccess } from "@/lib/library"
import { chooseMetrics, nobody, useMetrics } from "@/lib/metrics"
import { PLAN_NAMES, seePlans } from "@/lib/plans"
import { leaveTo } from "@/lib/purchase"
import { setLook, useLook, useSystemStill } from "@/lib/look"
import { closeProfile, focusOpener } from "@/lib/page"
import { forgetChats } from "@/lib/sky-chat"
import { flushAndClear, USER_KEY } from "@/lib/sync"
import { cn } from "@/lib/utils"
import type { User } from "@shared/api"

const reason = (e: unknown) => (e instanceof ApiRequestError ? errorText(e) : failureText("OFFLINE"))

/** Who they are, how the app looks and reads, and logging out. It covers the planner, which stays as it was. */
export function ProfilePage() {
  const user = useUser()
  const lang = useLang()
  const look = useLook()
  const metrics = useMetrics()
  const systemStill = useSystemStill()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const { title } = document
    document.title = `${t("Profile")} - SkyHop`
    heading.current?.focus({ preventScroll: true })
    return () => {
      document.title = title
      focusOpener()
    }
  }, [])

  return (
    <main className="profile-page fixed inset-0 isolate z-40 overflow-x-hidden overflow-y-auto overscroll-contain bg-sidebar dark:bg-background text-foreground transition-opacity duration-150 ease-out starting:opacity-0">
      <ProfileSky />
      <div className="pointer-events-none sticky top-0 z-10">
        <div className="mx-auto flex h-16 max-w-2xl items-center px-4 sm:px-6">
          <Button variant="outline" className="pointer-events-auto rounded-full border-transparent bg-background/80 px-3 shadow-sm backdrop-blur-md hover:bg-background dark:border-transparent dark:bg-background/70 dark:hover:bg-background pointer-coarse:h-10" onClick={closeProfile}>
            <ArrowLeftIcon />
            {t("Back To The Map")}
          </Button>
        </div>
      </div>
      <div className="profile-parts mx-auto grid max-w-2xl grid-cols-1 gap-8 px-4 pt-10 pb-16 sm:px-6 sm:pt-14">
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">
          {t("Profile")}
        </h1>

        <Account key={user?.id} user={user} />
        <YourPlan />

        <Section title={t("Preferences")}>
          <div className="grid gap-3 p-4">
            <span className="text-sm font-medium">{t("Theme")}</span>
            <ThemeChoice />
          </div>
          <Row title={t("Language")}>
            <Choice
              label={t("Language")}
              name="language"
              value={lang}
              options={[
                { value: "en", label: "English" },
                { value: "zh", label: "中文" },
                { value: "es", label: "Español" },
              ]}
              onChange={(next) => {
                chooseLang(next)
                // Google Maps can only be loaded in one language per visit.
                if (usesGoogle()) location.reload()
              }}
            />
          </Row>
        </Section>

        <Section title={t("Accessibility")}>
          <Row title={t("Text Size")}>
            <Choice
              label={t("Text Size")}
              name="text"
              value={look.text}
              options={[
                { value: "small", label: t("Small") },
                { value: "normal", label: t("Normal") },
                { value: "large", label: t("Large") },
              ]}
              onChange={(text) => setLook({ text })}
            />
          </Row>
          <Toggle
            title={t("Reduce Motion")}
            hint={t(systemStill ? "Your device already asks for this." : "Things appear in place instead of moving.")}
            checked={look.lessMotion || systemStill}
            disabled={systemStill}
            onChange={(lessMotion) => setLook({ lessMotion })}
          />
          <Toggle title={t("Increase Contrast")} hint={t("Stronger text and clearer outlines.")} checked={look.moreContrast} onChange={(moreContrast) => setLook({ moreContrast })} />
        </Section>

        {metrics.on && (
          <Section title={t("Privacy")}>
            <Toggle title={t("Help Improve SkyHop")} hint={t("Shares how you use it, but never your places or chats.")} checked={metrics.allowed} onChange={(on) => chooseMetrics(on ? "yes" : "no")} />
          </Section>
        )}

        {/* Phones and tablets have no keys to press. */}
        <div className="pointer-coarse:hidden">
          <Section title={t("Keyboard Shortcuts")}>
            <HotkeyRow action="sidebar" />
            <HotkeyRow action="previous" />
            <HotkeyRow action="next" />
          </Section>
        </div>

        <Leaving user={user} />
      </div>
    </main>
  )
}

/** Which plan they have and what's left of it. Nothing until the plans start. */
function YourPlan() {
  const access = useAccess()
  const [opening, setOpening] = useState(false)
  if (!access?.plan) return null
  const { plan, endsAt, renewsAt, paid, passEndsAt, sky } = access
  const day = (at: string) => new Date(at).toLocaleDateString(locale(), { dateStyle: "long" })
  const manage = async () => {
    setOpening(true)
    try {
      await leaveTo((await openPortal()).url)
    } catch (e) {
      toast.error(t("Couldn't open your subscription"), { description: reason(e) })
    }
    setOpening(false)
  }
  return (
    <Section title={t("Plan")}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4">
        <div className="grid gap-0.5">
          <p className="font-medium">{t(PLAN_NAMES[plan])}</p>
          {endsAt && <p className="text-sm text-muted-foreground">{t("Until {date}", { date: day(endsAt) })}</p>}
          {renewsAt && <p className="text-sm text-muted-foreground">{t("Renews on {date}", { date: day(renewsAt) })}</p>}
          {passEndsAt && passEndsAt !== endsAt && <p className="text-sm text-muted-foreground">{t("Trip Pass until {date}", { date: day(passEndsAt) })}</p>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {paid && (
            <Button variant="outline" disabled={opening} focusableWhenDisabled className="data-disabled:opacity-50 pointer-coarse:h-10" onClick={() => void manage()}>
              {t("Manage Subscription")}
            </Button>
          )}
          {plan !== "premium" && (
            <Button variant="outline" className="pointer-coarse:h-10" onClick={seePlans}>
              {t("See Plans")}
            </Button>
          )}
        </div>
      </div>
      <Row title={t("Questions For Sky")}>
        <span className="text-sm text-muted-foreground">{!sky ? t("Unlimited") : sky.per === "once" ? t("{n} of {max} left", { n: sky.left, max: sky.max }) : t("{n} of {max} left this month", { n: sky.left, max: sky.max })}</span>
      </Row>
      <Row title={t("Saving Trips")}>
        <span className="text-sm text-muted-foreground">{access.trips === 1 ? t("1 itinerary") : t("Included")}</span>
      </Row>
      <Row title={t("Planning Together")}>
        <span className="text-sm text-muted-foreground">{access.people > 0 ? t("Up to {n} people", { n: access.people }) : t("As a guest")}</span>
      </Row>
    </Section>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="grid grid-cols-1 gap-2.5">
      <h2 id={id} className="px-1 text-sm font-medium text-muted-foreground">
        {title}
      </h2>
      <div className="divide-y divide-border rounded-xl border border-border bg-card">{children}</div>
    </section>
  )
}

const Row = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3">
    <span className="text-sm font-medium">{title}</span>
    {children}
  </div>
)

/** The whole row can be pressed. */
function Toggle({ title, hint, checked, disabled, onChange }: { title: string; hint: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  const id = useId()
  return (
    <label className={cn("flex min-h-14 items-center justify-between gap-4 px-4 py-3", !disabled && "cursor-pointer")}>
      <span className="grid gap-0.5">
        <span id={id} className="text-sm font-medium">
          {title}
        </span>
        <span id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </span>
      </span>
      <Switch aria-labelledby={id} aria-describedby={`${id}-hint`} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </label>
  )
}

function Account({ user }: { user: User | null }) {
  const [name, setName] = useState(user?.name ?? "")
  const [nameError, setNameError] = useState<string>()
  const [saving, setSaving] = useState(false)
  /** The new photo while it's on its way up. */
  const [preview, setPreview] = useState<string | null>(null)
  const [photoBusy, setPhotoBusy] = useState(false)
  const [photoError, setPhotoError] = useState<string>()
  const file = useRef<HTMLInputElement>(null)
  const nameField = useRef<HTMLInputElement>(null)
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview])
  const changed = !!user && name.trim() !== user.name

  const photo = async (work: () => Promise<void>) => {
    setPhotoError(undefined)
    setPhotoBusy(true)
    try {
      await work()
    } catch (e) {
      setPhotoError(reason(e))
      setPreview(null)
    } finally {
      setPhotoBusy(false)
    }
  }
  const changePhoto = (chosen: File) =>
    photo(async () => {
      const blob = await avatarImage(chosen).catch((e: Error) => {
        setPhotoError(tr(e.message))
        return null
      })
      if (!blob) return
      setPreview(URL.createObjectURL(blob))
      changeUser({ image: (await uploadAvatar(blob)).image })
    })
  const removePhoto = () =>
    photo(async () => {
      await deleteAvatar()
      setPreview(null)
      changeUser({ image: null })
    })

  const save = async () => {
    const trimmed = name.trim()
    if (saving || !changed) return
    if (!trimmed) {
      setNameError(t("Enter your name."))
      nameField.current?.focus()
      return
    }
    setSaving(true)
    try {
      const saved = (await updateMe({ name: trimmed })).user.name
      changeUser({ name: saved })
      setName(saved)
      toast.success(t("Name saved"), { id: "name" })
    } catch (e) {
      setNameError(reason(e))
    }
    setSaving(false)
  }

  return (
    <Section title={t("Account")}>
      <div className="grid grid-cols-1 gap-2 p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <UserAvatar user={user} image={preview ?? user?.image} className={cn("size-16 text-xl transition-opacity duration-150 ease-out", photoBusy && "opacity-60")} />
          <div className="min-w-0 flex-1 basis-40">
            <p className="truncate font-medium">{user?.name ?? t("Your account")}</p>
            <p className="truncate text-sm text-muted-foreground">{user?.email}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {user?.image && (
              <Button variant="ghost" disabled={photoBusy} focusableWhenDisabled className="text-muted-foreground data-disabled:opacity-50 pointer-coarse:h-10" onClick={() => void removePhoto()}>
                {t("Remove Photo")}
              </Button>
            )}
            <Button variant="outline" disabled={!user || photoBusy} focusableWhenDisabled className="data-disabled:opacity-50 pointer-coarse:h-10" onClick={() => file.current?.click()}>
              {t("Change Photo")}
            </Button>
          </div>
          <input
            ref={file}
            type="file"
            accept="image/*"
            aria-label={t("Photo")}
            className="hidden"
            onChange={(e) => {
              const chosen = e.target.files?.[0]
              e.target.value = "" // so the same file can be chosen again
              if (chosen) void changePhoto(chosen)
            }}
          />
        </div>
        <FieldError>{photoError}</FieldError>
      </div>
      <form
        noValidate
        className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label htmlFor="profile-name" className="text-sm font-medium">
          {t("Your Name")}
        </label>
        <div className="flex min-w-0 flex-1 basis-56 justify-end gap-2">
          <Input
            ref={nameField}
            id="profile-name"
            autoComplete="name"
            maxLength={100}
            disabled={!user}
            value={name}
            aria-invalid={!!nameError}
            aria-describedby={nameError ? "profile-name-error" : undefined}
            className="max-w-64 max-sm:max-w-none pointer-coarse:h-10"
            onChange={(e) => {
              setName(e.target.value)
              setNameError(undefined)
            }}
          />
          <Button type="submit" disabled={!changed || saving} focusableWhenDisabled className="data-disabled:opacity-50 pointer-coarse:h-10">
            {t(saving ? "Saving…" : "Save")}
          </Button>
        </div>
        <FieldError id="profile-name-error" className="basis-full">
          {nameError}
        </FieldError>
      </form>
      {user?.publicId && <UserId id={user.publicId} />}
    </Section>
  )
}

/** What they give a friend to be invited by. */
function UserId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Not allowed here. It can still be read.
    }
  }
  const label = t(copied ? "Copied" : "Copy User ID")
  return (
    <Row title={t("User ID")}>
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-sm font-medium tracking-wider select-all">{id}</span>
        <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-10" aria-label={label} title={label} onClick={() => void copy()}>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
    </Row>
  )
}

/** Logging out, or for good. */
function Leaving({ user }: { user: User | null }) {
  const [dialog, setDialog] = useState<"delete" | "unsaved" | null>(null)
  const [leaving, setLeaving] = useState(false)
  const show = (name: NonNullable<typeof dialog>) => (open: boolean) => setDialog((d) => (open ? name : d === name ? null : d))

  const signOut = async () => {
    const failure = await failureOf(authClient.signOut())
    if (!failure) {
      nobody()
      forgetChats()
      return location.replace("/login")
    }
    setLeaving(false)
    toast.error(t("Couldn't log out"), { description: failureText(failure) })
  }
  const logOut = async () => {
    if (leaving) return
    setLeaving(true)
    // Usually instant; on a bad connection it can take ten seconds.
    const slow = setTimeout(() => toast.loading(t("Saving your changes…"), { id: "logging-out" }), 500)
    const saved = await flushAndClear().catch(() => false)
    clearTimeout(slow)
    toast.dismiss("logging-out")
    if (saved) return signOut()
    setLeaving(false)
    setDialog("unsaved")
  }
  const forget = () => {
    // Changes still waiting to be sent have nowhere to go now.
    for (const key of Object.keys(localStorage)) if (key === USER_KEY || key.startsWith(`skyhop:outbox:${user?.id}:`)) localStorage.removeItem(key)
    nobody()
    forgetChats()
    location.replace("/")
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button variant="outline" size="lg" disabled={leaving} focusableWhenDisabled className="bg-card data-disabled:opacity-50 pointer-coarse:h-11" onClick={() => void logOut()}>
        <LogOutIcon />
        {t("Log Out")}
      </Button>
      <Button variant="ghost" size="lg" disabled={!user} className="text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:h-11" onClick={() => setDialog("delete")}>
        {t("Delete Account")}
      </Button>
      <DeleteAccountDialog open={dialog === "delete"} onOpenChange={show("delete")} onDeleted={forget} />
      <ConfirmDialog
        open={dialog === "unsaved"}
        onOpenChange={show("unsaved")}
        title={t("Log out before everything is saved?")}
        description={t("Some changes haven't reached your account yet. They stay in this browser and are saved the next time you log in here.")}
        confirmLabel={t("Log Out")}
        onConfirm={() => void signOut()}
      />
    </div>
  )
}
