import { useRef, useState } from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { UserAvatar } from "@/components/user-avatar"
import { CODE_LENGTH, PublicId } from "../../shared/api"
import type { Person, Whom } from "@shared/api"
import { errorText, findPerson } from "@/lib/api"
import { t } from "@/lib/i18n"
import { getCode, inviteTo } from "@/lib/library"
import { inviteLink } from "@/lib/invite"

/** Wait until they pause, so "ana@example.co" isn't looked up on the way to ".com". */
const PAUSE_MS = 300

/** Who they mean, once it's a whole ID or email address. */
function whomIn(typed: string): Whom | null {
  const id = PublicId.safeParse(typed)
  if (id.success) return { publicId: id.data }
  return /^\S+@\S+\.\S{2,}$/.test(typed) ? { email: typed } : null
}

/** Find someone by their user ID, or their email address, and invite them to the open itinerary. The parent remounts it (via key) each time it opens. */
export function SendDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  /** Undefined until a whole ID or address is there, null when it's nobody's. */
  const [person, setPerson] = useState<Person | null>()
  /** An answer about someone that was changed meanwhile is ignored. */
  const latest = useRef("")

  const search = async (typed: string) => {
    const text = typed.trim()
    latest.current = text
    setPerson(undefined)
    const whom = whomIn(text)
    if (!whom) return
    await new Promise((done) => setTimeout(done, PAUSE_MS))
    if (latest.current !== text) return
    try {
      const found = await findPerson(whom)
      if (latest.current === text) setPerson(found.person)
    } catch (e) {
      if (latest.current === text) toast.error(t("Search failed"), { description: errorText(e) })
    }
  }

  const send = async () => {
    const whom = whomIn(latest.current)
    if (!person || !whom) return
    onOpenChange(false)
    try {
      await inviteTo(whom)
      toast.success(t("Invitation sent"))
    } catch (e) {
      toast.error(t("Couldn't send the invitation"), { description: errorText(e) })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          noValidate
          className="grid min-w-0 gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("Send Itinerary")}</DialogTitle>
          </DialogHeader>
          <Input autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={254} aria-label={t("Search by User ID")} placeholder={t("Search by User ID")} onChange={(e) => void search(e.target.value)} />
          <div role="status" className="flex h-9 min-w-0 items-center gap-3 text-sm">
            {person && (
              <>
                <UserAvatar user={person} className="size-9 text-xs" />
                <p className="min-w-0 flex-1 truncate font-medium">{person.name}</p>
                <Button type="submit">{t("Send")}</Button>
              </>
            )}
            {person === null && <p className="text-muted-foreground">{t("No one found")}</p>}
          </div>
        </form>
        <Code />
      </DialogContent>
    </Dialog>
  )
}

/** A code to share instead, for anyone who gets it. Made only when asked for, so that few of them exist. */
function Code() {
  const [code, setCode] = useState<string>()
  const [state, setState] = useState<"making" | "copied">()

  const make = async () => {
    if (state) return
    setState("making")
    try {
      setCode(await getCode())
    } catch (e) {
      toast.error(t("Couldn't make a code"), { description: errorText(e) })
    }
    setState(undefined)
  }
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setState("copied")
      setTimeout(() => setState(undefined), 1500)
    } catch {
      // Not allowed here. It can still be read.
    }
  }

  return (
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2 border-t pt-4 box-content">
      <p className="text-sm font-medium">{t("Invite Code")}</p>
      <div role="status" className="flex items-center gap-1.5 font-mono text-lg font-semibold tracking-[0.2em]">
        {code ? (
          <span title={t("Works for 24 hours")} className="select-all">{code}</span>
        ) : (
          <span aria-hidden className="text-muted-foreground">{"_".repeat(CODE_LENGTH)}</span>
        )}
      </div>
      {code ? (
        <>
          <Button type="button" variant="ghost" size="icon-sm" className="-ml-2" aria-label={t(state === "copied" ? "Copied" : "Copy Code")} title={t(state === "copied" ? "Copied" : "Copy Code")} onClick={() => void copy(code)}>
            {state === "copied" ? <CheckIcon /> : <CopyIcon />}
          </Button>
          <Button type="button" variant="outline" className="ml-auto" onClick={() => void copy(inviteLink(code))}>
            {t("Copy Link")}
          </Button>
        </>
      ) : (
        <Button type="button" variant="outline" className="ml-auto" aria-disabled={state === "making"} onClick={() => void make()}>
          {t("Create Code")}
        </Button>
      )}
    </div>
  )
}
