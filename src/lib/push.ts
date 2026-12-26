import type { RealtimeChannel, RealtimeClient } from "@supabase/realtime-js"
import type { LiveTicket } from "@shared/api"

/** When the server couldn't say where to listen. */
const AGAIN_MS = 60_000
/** Not everyone gets the next hour's name in the same second. */
const SPREAD_MS = 60_000

type Heard = {
  /** Something changed. It doesn't say what: that's loaded from our own API. */
  changed: () => void
  /** Whether it's listening now. While it isn't, a change could go unheard. */
  listening: (is: boolean) => void
}

/** One connection for everything this page listens to: Supabase counts them. */
let shared: { client: RealtimeClient; url: string; key: string; users: number } | undefined
async function connect(url: string, key: string) {
  // Only those who use it load it.
  const { RealtimeClient } = await import("@supabase/realtime-js")
  if (shared && (shared.url !== url || shared.key !== key)) {
    // The settings changed: what still listens there joins again when its hour ends.
    shared.client.disconnect()
    shared = undefined
  }
  shared ??= { client: new RealtimeClient(url, { params: { apikey: key } }), url, key, users: 0 }
  shared.users++
  return shared
}
function leaveShared(used: NonNullable<typeof shared>, channel: RealtimeChannel) {
  void used.client.removeChannel(channel).catch(() => {})
  if (--used.users > 0) return
  used.client.disconnect()
  if (shared === used) shared = undefined
}

/**
 * Hears at once that something changed, for those the server gives a ticket: on Premium, or in a Premium host's trip. The browser listens to
 * Supabase directly, on a name that only the server can make and that changes every hour. For everyone else it does nothing. Returns how to stop.
 */
export function listen(ticket: () => Promise<LiveTicket>, heard: Heard) {
  let stopped = false
  let timer = 0
  let joined: { used: NonNullable<typeof shared>; channel: RealtimeChannel } | undefined

  const leave = () => {
    heard.listening(false)
    if (joined) leaveShared(joined.used, joined.channel)
    joined = undefined
  }
  const start = async () => {
    clearTimeout(timer)
    const answer = await ticket().catch(() => undefined)
    if (stopped) return
    leave()
    // Not for them, or not set up here: asking does it.
    if (answer?.live === null) return
    if (!answer) return void (timer = window.setTimeout(start, AGAIN_MS))
    const { url, key, topic, until } = answer.live
    try {
      const used = await connect(url, key)
      const channel = used.client.channel(topic).on("broadcast", { event: "changed" }, () => heard.changed())
      joined = { used, channel }
      if (stopped) return leave()
      // It joins again by itself when the connection was lost, and says so here.
      channel.subscribe((status) => stopped || heard.listening(status === "SUBSCRIBED"))
    } catch {
      leave()
    }
    timer = window.setTimeout(start, Math.max(AGAIN_MS, Date.parse(until) - Date.now() + Math.random() * SPREAD_MS))
  }
  void start()
  return () => {
    stopped = true
    clearTimeout(timer)
    leave()
  }
}
