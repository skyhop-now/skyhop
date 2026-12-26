/** Hearing at once that a shared trip changed: who may listen, and when the server says so. */
import { sql } from "drizzle-orm"
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import { subscription } from "../server/db/schema.js"
import { inboxFor, ticketFor } from "../server/live.js"
import type { LiveTicket } from "../shared/api.js"
import { aPlace, fullTrip, gone, makeApp, newItinerary, ok, refused, signUp, type Person, type TestApp } from "./helpers.js"

let t: TestApp
let host: Person
let guest: Person
let id: string
const HOUR_MS = 3_600_000

beforeAll(async () => {
  t = await makeApp()
  // Stands in for Supabase's own function, and keeps what it was asked to send.
  await t.db.execute(sql`create schema realtime`)
  await t.db.execute(sql`create table realtime.sent (payload jsonb, event text, topic text, private boolean)`)
  await t.db.execute(sql`create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as 'insert into realtime.sent values ($1, $2, $3, $4)'`)
})
beforeEach(async () => {
  vi.stubEnv("SKYHOP_PLANS", "on")
  vi.stubEnv("SKYHOP_SUPABASE_URL", "https://abc.supabase.co/")
  vi.stubEnv("SKYHOP_SUPABASE_KEY", "sb_publishable_test")
  ;[host, guest] = [await signUp(t), await signUp(t)]
  await give(host, "premium")
  await give(guest, "plus")
  id = (await newItinerary(host, fullTrip())).id
  await gone(host.post("/invitations", { itineraryId: id, email: guest.email }))
  await gone(guest.post(`/invitations/${id}/accept`, {}))
  // The invitation was told, a moment after it was answered.
  await vi.waitFor(async () => expect((await all()).map((s) => s.topic)).toContain(inboxFor(guest.id)!.topic))
  await t.db.execute(sql`delete from realtime.sent`)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

const give = (person: Person, plan: "plus" | "premium", endsAt: Date | null = null) =>
  t.db.insert(subscription).values({ userId: person.id, plan, endsAt }).onConflictDoUpdate({ target: subscription.userId, set: { plan, endsAt } })
const liveOf = async (who: Person, trip = id) => (await ok<LiveTicket>(who.get(`/itineraries/${trip}/live`))).live
type Sent = { payload: unknown; event: string; topic: string; private: boolean }
const all = async () => ((await t.db.execute(sql`select * from realtime.sent`)) as unknown as { rows: Sent[] }).rows
/** What was told about trips. */
const sent = async () => (await all()).filter((s) => s.topic.startsWith("trip-"))
const told = async () => (await all()).filter((s) => s.topic.startsWith("you-"))
const here = (who: Person) => ok(who.post(`/itineraries/${id}/here`, {}))
const addPlace = (who: Person) => ok(who.post(`/itineraries/${id}/places`, { place: aPlace() }), 201)

test("Premium is told where to listen, and so is everyone in a Premium host's trip, also on Free", async () => {
  const live = await liveOf(host)
  expect(live).toMatchObject({ url: "wss://abc.supabase.co/realtime/v1", key: "sb_publishable_test" })
  expect(live!.topic).toMatch(/^trip-[\w-]{43}$/)
  expect(live!.topic).not.toContain(id)
  expect(Date.parse(live!.until) - Date.now()).toBeLessThanOrEqual(HOUR_MS)
  // On Plus, thanks to the host. And on Free, as after their own plan ended.
  expect(await liveOf(guest)).toEqual(live)
  await give(guest, "plus", new Date(Date.now() - 1000))
  expect(await liveOf(guest)).toEqual(live)
  await give(guest, "premium")
  expect(await liveOf(guest)).toEqual(live)
})

test("in a Plus host's trip, only those on Premium are told", async () => {
  const other = await signUp(t)
  await give(other, "premium")
  await gone(host.post("/invitations", { itineraryId: id, email: other.email }))
  await gone(other.post(`/invitations/${id}/accept`, {}))
  await give(host, "plus")
  expect(await liveOf(host)).toBeNull()
  expect(await liveOf(guest)).toBeNull()
  expect(await liveOf(other)).not.toBeNull()
  // A host whose Premium ended lifts nobody, themselves included.
  await give(host, "premium", new Date(Date.now() - 1000))
  expect(await liveOf(host)).toBeNull()
  expect(await liveOf(guest)).toBeNull()
  expect(await liveOf(other)).not.toBeNull()
})

test("nobody is told about a trip that isn't theirs", async () => {
  const [stranger, invited] = [await signUp(t), await signUp(t)]
  for (const who of [stranger, invited]) await give(who, "premium")
  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  for (const who of [stranger, invited]) await refused(who.get(`/itineraries/${id}/live`), 404)
  await ok(guest.del(`/itineraries/${id}`))
  await give(guest, "premium")
  await refused(guest.get(`/itineraries/${id}/live`), 404)
})

test("without Supabase, or before the plans start, everyone asks for the version", async () => {
  vi.stubEnv("SKYHOP_SUPABASE_KEY", "")
  expect(await liveOf(host)).toBeNull()
  await here(guest)
  await addPlace(host)
  vi.stubEnv("SKYHOP_SUPABASE_KEY", "sb_publishable_test")
  vi.stubEnv("SKYHOP_SUPABASE_URL", "http://abc.supabase.co")
  expect(await liveOf(host)).toBeNull()
  vi.stubEnv("SKYHOP_SUPABASE_URL", "https://abc.supabase.co")
  vi.stubEnv("SKYHOP_PLANS", "")
  expect(await liveOf(host)).toBeNull()
  expect(await sent()).toEqual([])
})

test("the name is new every hour, and each trip has its own", async () => {
  const at = 500_000 * HOUR_MS
  const now = ticketFor(id, at)!
  expect(ticketFor(id, at + HOUR_MS - 1)).toEqual(now)
  expect(now.until).toBe(new Date(at + HOUR_MS).toISOString())
  expect(ticketFor(id, at + HOUR_MS)!.topic).not.toBe(now.topic)
  expect(ticketFor("another", at)!.topic).not.toBe(now.topic)
})

test("a change is told to those who have the trip open, and says nothing about it", async () => {
  await here(host)
  await addPlace(guest)
  await vi.waitFor(async () => expect(await sent()).toHaveLength(1))
  expect(await sent()).toEqual([{ payload: {}, event: "changed", topic: (await liveOf(host))!.topic, private: false }])
})

test("nothing is told when nobody else has it open, or when nothing changed for them", async () => {
  await here(host)
  await addPlace(host) // only the one who changed it is there
  await ok(guest.patch(`/itineraries/${id}`, { display: { tab: "days" } })) // their own tab
  await refused(guest.post(`/itineraries/${id}/places`, { place: { ...aPlace(), categoryId: "nowhere" } }), 400, 404, 409, 422)
  await ok(guest.get(`/itineraries/${id}/version`))
  await new Promise((done) => setTimeout(done, 50))
  expect(await sent()).toEqual([])
})

test("the others hear at once that sharing stopped, that the trip is gone, or that someone left or declined", async () => {
  const topic = (await liveOf(host))!.topic
  const heard = async (times: number) => {
    await vi.waitFor(async () => expect(await sent()).toHaveLength(times))
    expect((await sent()).every((s) => s.topic === topic)).toBe(true)
  }
  const invited = await signUp(t)
  await give(invited, "plus")
  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  await here(host)
  await gone(invited.del(`/invitations/${id}`))
  await heard(1)
  await gone(invited.del(`/invitations/${id}`)) // again: nothing to say
  await ok(guest.del(`/itineraries/${id}`)) // leaves
  await heard(2)

  await gone(host.post("/invitations", { itineraryId: id, email: guest.email }))
  await gone(guest.post(`/invitations/${id}/accept`, {}))
  await heard(3) // the host has it open, and sees them join
  await here(guest)
  await gone(host.del(`/itineraries/${id}/people`))
  await heard(4)
  await refused(guest.get(`/itineraries/${id}/version`), 404)
  await gone(host.del(`/itineraries/${id}/people`)) // nobody is left to tell
  await new Promise((done) => setTimeout(done, 50))
  await heard(4)

  await gone(host.post("/invitations", { itineraryId: id, email: guest.email }))
  await gone(guest.post(`/invitations/${id}/accept`, {}))
  await here(guest)
  await ok(host.del(`/itineraries/${id}`))
  await heard(5)
})

test("an invitation is told to the one invited at once, and only Premium is told where to listen", async () => {
  const [invited, other] = [await signUp(t), await signUp(t)]
  await give(invited, "premium")
  await give(other, "plus")
  const inbox = (who: Person) => ok<LiveTicket>(who.get("/invitations/live")).then((a) => a.live)
  const mine = await inbox(invited)
  expect(mine).toMatchObject({ url: "wss://abc.supabase.co/realtime/v1", key: "sb_publishable_test" })
  expect(mine!.topic).toMatch(/^you-[\w-]{43}$/)
  expect(mine!.topic).not.toContain(invited.id)
  // Each their own, and a Premium host doesn't give it to someone who isn't in a trip yet.
  expect((await inbox(host))!.topic).not.toBe(mine!.topic)
  expect(await inbox(other)).toBeNull()
  expect(await inbox(guest)).toBeNull()

  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  await vi.waitFor(async () => expect(await told()).toEqual([{ payload: {}, event: "changed", topic: mine!.topic, private: false }]))
  // Inviting again changes nothing, so there's nothing to tell.
  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  await new Promise((done) => setTimeout(done, 50))
  expect(await told()).toHaveLength(1)

  // Taken back with the trip's sharing, or with the trip.
  await gone(host.del(`/itineraries/${id}/people`))
  await vi.waitFor(async () => expect((await told()).map((s) => s.topic)).toEqual([mine!.topic, mine!.topic]))
  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  await ok(host.del(`/itineraries/${id}`))
  await vi.waitFor(async () => expect((await told()).filter((s) => s.topic === mine!.topic)).toHaveLength(4))
})

test("the others hear at once that someone joined, by invitation or with the code", async () => {
  const [invited, coded] = [await signUp(t), await signUp(t)]
  for (const who of [invited, coded]) await give(who, "plus")
  const version = async () => (await ok<{ updatedAt: string }>(host.get(`/itineraries/${id}/version`))).updatedAt
  const topic = (await liveOf(host))!.topic
  await here(host)
  await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
  const before = await version()
  await gone(invited.post(`/invitations/${id}/accept`, {}))
  await vi.waitFor(async () => expect((await sent()).map((s) => s.topic)).toEqual([topic]))
  const joined = await version()
  expect(joined).not.toBe(before)
  // Accepting again changes nothing.
  await gone(invited.post(`/invitations/${id}/accept`, {}))
  expect(await version()).toBe(joined)

  const { code } = await ok<{ code: string }>(host.post("/invitations/code", { itineraryId: id }))
  await gone(coded.post("/invitations/code/join", { code }))
  await vi.waitFor(async () => expect((await sent()).map((s) => s.topic)).toEqual([topic, topic]))
  expect(await version()).not.toBe(joined)
})

test("right after the hour, the last hour's name is told too", async () => {
  const { signal } = await import("../server/live.js")
  await here(guest)
  const at = (Math.floor(Date.now() / HOUR_MS) + 1) * HOUR_MS
  await signal(t.db, id, host.id, { now: at + 1000 })
  expect((await sent()).map((s) => s.topic)).toEqual([ticketFor(id, at)!.topic, ticketFor(id, at - 1)!.topic])
  await t.db.execute(sql`delete from realtime.sent`)
  await signal(t.db, id, host.id, { now: at + 10 * 60_000 })
  expect((await sent()).map((s) => s.topic)).toEqual([ticketFor(id, at)!.topic])
})

test("saving still works when it can't be told", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
  await t.db.execute(sql`alter function realtime.send(jsonb, text, text, boolean) rename to send_away`)
  try {
    await here(host)
    await addPlace(guest)
    await vi.waitFor(() => expect(quiet).toHaveBeenCalledOnce())
    expect(String(quiet.mock.calls[0][0])).not.toContain(id)
  } finally {
    await t.db.execute(sql`alter function realtime.send_away(jsonb, text, text, boolean) rename to send`)
    quiet.mockRestore()
  }
})
