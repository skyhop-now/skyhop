import { useEffect, useRef, useState } from "react"
import { REGEXP_ONLY_DIGITS_AND_CHARS } from "input-otp"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { FieldError } from "@/components/ui/field"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp"
import { Label } from "@/components/ui/label"
import { loadClouds } from "@/components/join-sky"
import { toast } from "sonner"
import { ApiRequestError, errorText, lookAtCode } from "@/lib/api"
import { t } from "@/lib/i18n"
import { CODE_LENGTH } from "../../shared/api"
import type { Invitation } from "@shared/api"
import { stillness } from "@/lib/look"

/** Type an invite code: the right one goes through by itself. The parent remounts it (via key) each time it opens. */
export function JoinDialog({ open, onOpenChange, onJoin }: { open: boolean; onOpenChange: (open: boolean) => void; onJoin: (invite: Invitation, code: string) => void }) {
  const [code, setCode] = useState("")
  const [error, setError] = useState<string>()
  /** An answer about a code that was changed meanwhile is ignored, and so is one after closing. */
  const latest = useRef("")
  const slots = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) loadClouds()
    else latest.current = ""
  }, [open])

  const change = async (typed: string) => {
    const next = typed.toUpperCase()
    if (next === latest.current) return
    latest.current = next
    setCode(next)
    setError(undefined)
    if (next.length < CODE_LENGTH) return
    try {
      const invite = await lookAtCode(next)
      if (latest.current !== next) return
      onOpenChange(false)
      onJoin(invite, next)
    } catch (e) {
      if (latest.current !== next) return
      // Offline, or too many wrong ones: the code itself may be right.
      if (!(e instanceof ApiRequestError) || e.status !== 404) return void toast.error(t("Couldn't join the itinerary"), { description: errorText(e) })
      setError(t("This invite has expired or was taken back."))
      if (!stillness()) slots.current?.animate({ transform: [0, -8, 7, -5, 4, -2, 0].map((x) => `translateX(${x}px)`) }, { duration: 420, easing: "ease-out" })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* As wide as the code, and no wider. */}
      <DialogContent className="w-fit gap-5 p-6 **:data-[slot=dialog-close]:top-4.5 **:data-[slot=dialog-close]:right-4.5">
        <DialogHeader>
          <DialogTitle>{t("Join An Itinerary")}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-2.5">
          <Label htmlFor="invite-code">{t("Invite Code")}</Label>
          <div ref={slots} className="w-fit">
            <InputOTP
              id="invite-code"
              autoFocus
              maxLength={CODE_LENGTH}
              pattern={REGEXP_ONLY_DIGITS_AND_CHARS}
              // Not a code from a text message, which is what these fields are usually for.
              autoComplete="off"
              inputMode="text"
              autoCapitalize="characters"
              pushPasswordManagerStrategy="none"
              pasteTransformer={(text) => text.replace(/[^a-z\d]/gi, "")}
              value={code}
              onChange={(typed) => void change(typed)}
              aria-invalid={!!error}
              aria-describedby={error ? "invite-code-error" : undefined}
            >
              <InputOTPGroup>
                {Array.from({ length: CODE_LENGTH }, (_, index) => (
                  <InputOTPSlot
                    key={index}
                    index={index}
                    aria-invalid={!!error}
                    className="size-10 text-lg font-semibold uppercase first:rounded-l-xl last:rounded-r-xl sm:size-13 aria-invalid:bg-destructive/10 aria-invalid:text-destructive dark:aria-invalid:bg-destructive/20"
                  />
                ))}
              </InputOTPGroup>
            </InputOTP>
          </div>
          {/* The red and the shake say it to everyone who sees them. */}
          <FieldError id="invite-code-error" className="sr-only">
            {error}
          </FieldError>
        </div>
      </DialogContent>
    </Dialog>
  )
}
