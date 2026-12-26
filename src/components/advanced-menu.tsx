import { useRef, useState } from "react"
import { DownloadIcon, LogOutIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, SendIcon, Trash2Icon, UploadIcon, UserIcon, UsersIcon } from "lucide-react"
import { toast } from "sonner"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { ItineraryDialog } from "@/components/itinerary-dialog"
import { JoinDialog } from "@/components/join-dialog"
import { SendDialog } from "@/components/send-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { UserAvatar } from "@/components/user-avatar"
import { readItinerary, type Itinerary } from "@/lib/itinerary"
import { errorText } from "@/lib/api"
import { canCreate, exportTrip, getTrip, isBlank, isGuest, isHost, isOnSmallPlan, isReadOnly, nameOf, stopSharing, useAccess, type Library } from "@/lib/library"
import { loadSidebarWidth } from "@/lib/sidebar-width"
import type { Invitation } from "@shared/api"
import { decline, useInvitations } from "@/lib/invitations"
import { sayOneTrip, sayPaid } from "@/lib/plans"
import { usePeople } from "@/lib/presence"
import type { TravelStore } from "@/lib/store"
import { count, t } from "@/lib/i18n"

export type Itineraries = {
  library: Library
  onImport: (i: Itinerary) => void
  onSwitch: (id: string) => void
  onCreate: (name: string) => void
  /** With a code. */
  onJoin: (invite: Invitation, code: string) => void
  onAccept: (invite: Invitation) => void
  onRename: (name: string) => void
  onDelete: () => void
}

/** Start or join an itinerary, send, rename or delete the open one, and move the open one in and out as a file. */
export function AdvancedMenu({ store, itineraries }: { store: TravelStore; itineraries: Itineraries }) {
  const { library, onImport, onCreate, onJoin, onAccept, onRename, onDelete } = itineraries
  const { items } = library
  const currentName = nameOf(library)
  const guest = isGuest(library)
  const locked = isReadOnly(library)
  const invitations = useInvitations()
  /** Anyone can join a trip. Inviting people to one is for Plus and Premium, and the server refuses it too. */
  const canHost = (useAccess()?.people ?? 0) > 0
  const ifPaid = (run: () => void) => () => (canHost ? run() : sayPaid())
  const label = [t("{name} options", { name: currentName }), invitations.length > 0 && count(invitations.length, "invitation")].filter(Boolean).join(", ")
  /** Everything has been deleted, or nothing started yet. */
  const none = items.length === 1 && isBlank(getTrip())
  const [naming, setNaming] = useState({ open: false, rename: false, session: 0 })
  const [joining, setJoining] = useState({ open: false, session: 0 })
  const [sending, setSending] = useState({ open: false, session: 0 })
  const [deleting, setDeleting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const people = usePeople()
  /** Someone would lose it. Also when it isn't known yet. */
  const othersIn = people.length === 0 || people.slice(1).some((p) => !p.isInvited)
  const fileRef = useRef<HTMLInputElement>(null)
  const [pending, setPending] = useState<Itinerary | null>(null)
  const isEmpty = store.places.length === 0 && store.days.length === 0

  const choose = async (file: File) => {
    try {
      const itinerary = await readItinerary(file)
      if (isEmpty) onImport(itinerary)
      else setPending(itinerary)
    } catch (e) {
      toast.error(t("Couldn't import"), { description: errorText(e) })
    }
  }

  const refuse = async (invite: Invitation) => {
    try {
      await decline(invite.id)
    } catch (e) {
      toast.error(t("Couldn't decline the invitation"), { description: errorText(e) })
    }
  }

  const stop = async () => {
    try {
      await stopSharing()
      toast.success(t("Only you have this itinerary now"))
    } catch (e) {
      toast.error(t("Couldn't stop sharing"), { description: errorText(e) })
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={label} title={label} className="relative text-muted-foreground pointer-coarse:size-10" />}>
          <MoreHorizontalIcon />
          {invitations.length > 0 && (
            <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[0.625rem] leading-none font-semibold text-white tabular-nums ring-2 ring-sidebar">{invitations.length}</span>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={invitations.length > 0 ? "min-w-62" : "min-w-52"}>
          {invitations.map((invite) => (
            <div key={invite.id} className="mb-1 rounded-lg border p-1">
              <DropdownMenuItem onClick={() => onAccept(invite)} className="gap-3 p-2">
                <UserAvatar user={invite.people[0]} className="size-10 text-sm" />
                <div className="grid min-w-0 gap-0.5">
                  <p className="text-base leading-tight font-semibold">{t("Accept Invitation")}</p>
                  <p className="max-w-52 truncate text-muted-foreground">{t("Host: {name}", { name: invite.people[0].name })}</p>
                  <p className="text-muted-foreground">{t("Participants: {n}", { n: invite.people.length })}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void refuse(invite)} aria-label={t("Decline the invitation from {name}", { name: invite.people[0].name })} className="justify-center text-muted-foreground">
                {t("Decline")}
              </DropdownMenuItem>
            </div>
          ))}
          <DropdownMenuItem onClick={() => (!canCreate() && isOnSmallPlan() ? sayOneTrip() : setNaming((n) => ({ open: true, rename: false, session: n.session + 1 })))}>
            <PlusIcon />
            {t("New Itinerary")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setJoining((j) => ({ open: true, session: j.session + 1 }))}>
            <UsersIcon />
            {t("Join Itinerary")}
          </DropdownMenuItem>
          {/* Only the host can invite. */}
          {!guest && (
            <DropdownMenuItem onClick={ifPaid(() => setSending((s) => ({ open: true, session: s.session + 1 })))}>
              <SendIcon />
              {t("Send Itinerary")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={locked} onClick={() => setNaming((n) => ({ open: true, rename: true, session: n.session + 1 }))}>
            <PencilIcon />
            {t("Rename Itinerary")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={locked} onClick={() => fileRef.current?.click()}>
            <UploadIcon />
            {t("Import Itinerary")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={isEmpty}
            onClick={() => {
              exportTrip(loadSidebarWidth())
              toast.success(t("Itinerary exported"), { description: t("The file includes your notes.") })
            }}
          >
            <DownloadIcon />
            {t("Export Itinerary")}
          </DropdownMenuItem>
          {isHost(library) && (
            <DropdownMenuItem onClick={() => (othersIn ? setStopping(true) : void stop())}>
              <UserIcon />
              {t("Stop Sharing")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" disabled={none && !guest} onClick={() => setDeleting(true)}>
            {guest ? <LogOutIcon /> : <Trash2Icon />}
            {t(guest ? "Leave Itinerary" : "Delete Itinerary")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        aria-label={t("Itinerary file")}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = "" // so the same file can be chosen again
          if (file) void choose(file)
        }}
      />

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={t("Replace “{name}”?", { name: currentName })}
        description={t("The file replaces everything in it. It's permanent!")}
        confirmLabel={t("Replace")}
        onConfirm={() => pending && onImport(pending)}
      />

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t(guest ? "Are you sure you want to leave “{name}”?" : "Are you sure you want to delete “{name}”?", { name: currentName })}
        description={t(guest ? "The others keep it. You need a new invitation to come back." : "It's permanent!")}
        {...(guest && { confirmLabel: t("Leave") })}
        onConfirm={() => onDelete()}
      />

      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        title={t("Stop sharing “{name}”?", { name: currentName })}
        description={t("Everyone else loses it. You keep it with all changes.")}
        confirmLabel={t("Stop Sharing")}
        onConfirm={() => void stop()}
      />

      <JoinDialog key={`join-${joining.session}`} open={joining.open} onOpenChange={(open) => setJoining((j) => ({ ...j, open }))} onJoin={onJoin} />

      <SendDialog key={`send-${sending.session}`} open={sending.open} onOpenChange={(open) => setSending((s) => ({ ...s, open }))} />

      <ItineraryDialog
        key={naming.session}
        open={naming.open}
        onOpenChange={(open) => setNaming((n) => ({ ...n, open }))}
        initialName={naming.rename ? currentName : undefined}
        onSubmit={(name) => {
          if (!naming.rename) onCreate(name)
          else if (name !== currentName) onRename(name)
        }}
      />
    </>
  )
}
