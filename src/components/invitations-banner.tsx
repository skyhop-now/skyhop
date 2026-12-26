import { UserAvatar } from "@/components/user-avatar"
import { Button } from "@/components/ui/button"
import { decline, useInvitations } from "@/lib/invitations"
import { errorText } from "@/lib/api"
import type { Invitation } from "@shared/api"
import { t } from "@/lib/i18n"
import { toast } from "sonner"

/** Pending invites, in view without opening the ⋯ menu. */
export function InvitationsBanner({ onAccept }: { onAccept: (invite: Invitation) => void }) {
  const invitations = useInvitations()
  if (!invitations.length) return null

  const refuse = async (invite: Invitation) => {
    try {
      await decline(invite.id)
    } catch (e) {
      toast.error(t("Couldn't decline the invitation"), { description: errorText(e) })
    }
  }

  return (
    <section aria-label={t("Invitations")} className="grid gap-2 rounded-xl border bg-muted/40 p-2">
      <p className="px-1 text-sm font-semibold">{t("Invitations")}</p>
      {invitations.map((invite) => (
        <div key={invite.id} className="grid min-w-0 gap-2 rounded-lg bg-background p-2">
          <div className="flex min-w-0 items-center gap-2">
            <UserAvatar user={invite.people[0]} className="size-9 shrink-0 text-xs" />
            <div className="grid min-w-0 flex-1 gap-0.5">
              <p className="truncate text-sm font-medium">{invite.name ?? t("My itinerary")}</p>
              <p className="truncate text-xs text-muted-foreground">{t("Host: {name}", { name: invite.people[0].name })}</p>
            </div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" className="flex-1" onClick={() => onAccept(invite)}>
              {t("Accept")}
            </Button>
            <Button size="sm" variant="ghost" className="flex-1" onClick={() => void refuse(invite)} aria-label={t("Decline the invitation from {name}", { name: invite.people[0].name })}>
              {t("Decline")}
            </Button>
          </div>
        </div>
      ))}
    </section>
  )
}
