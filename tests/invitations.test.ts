/** Planning together: who can invite, who can join, and what that opens. */
import { eq, sql } from "drizzle-orm"
import { beforeAll, beforeEach, expect, test } from "vitest"
import { FIRST_DISPLAY, LIMITS, type FoundPerson, type InvitationList, type ItineraryVersion, type JoinCode, type LookedUp, type MemberList } from "../shared/api.js"
import { LOOK_FAILED_HOUR, LOOK_MINUTE, LOOK_MS } from "../server/routes/invitations.js"
import { joinCode, presence, usage, user } from "../server/db/schema.js"
import { aCategory, aPlace, browser, contents, fullTrip, getMe, gone, list, makeApp, newItinerary, ok, PASSWORD, PNG, read, refused, signUp, uid, type Person, type TestApp } from "./helpers.js"

let t: TestApp
let host: Person
let guest: Person
let id: string
beforeAll(async () => void (t = await makeApp()))
beforeEach(async () => {
  ;[host, guest] = [await signUp(t), await signUp(t)]
  id = (await newItinerary(host, fullTrip())).id
})

const invite = (to: Person, by = host) => by.post("/invitations", { itineraryId: id, email: to.email })
const accept = (who: Person, trip = id) => who.post(`/invitations/${trip}/accept`, {})
const waiting = async (who: Person) => (await ok<InvitationList>(who.get("/invitations"))).invitations
const find = async (who: Person, email: string) => (await ok<FoundPerson>(who.post("/invitations/find", { email }))).person

test("a user ID finds and invites someone, without their address", async () => {
  const { publicId } = (await getMe(guest)).user
  expect(publicId).toMatch(/^[\dA-F]{8}$/)
  expect((await getMe(host)).user.publicId).not.toBe(publicId)
  const by = async (typed: string) => (await ok<FoundPerson>(host.post("/invitations/find", { publicId: typed }))).person
  expect(await by(` ${publicId!.toLowerCase()} `)).toEqual({ name: "Test person", image: null })
  expect(await by((await getMe(host)).user.publicId!)).toBeNull()
  for (const bad of [publicId!.slice(1), `${publicId}0`, "ZZZZZZZZ", ""]) await refused(host.post("/invitations/find", { publicId: bad }), 400)
  await gone(host.post("/invitations", { itineraryId: id, publicId }))
  expect((await ok<InvitationList>(guest.get("/invitations"))).invitations.map((i) => i.id)).toEqual([id])
  await refused(host.post("/invitations", { itineraryId: id }), 400)
})

test("finds someone by their whole address, and says only their name and picture", async () => {
  expect(await find(host, ` ${guest.email.toUpperCase()} `)).toEqual({ name: "Test person", image: null })
  expect(await find(host, "nobody@example.com")).toBeNull()
  expect(await find(host, host.email)).toBeNull()
  await refused(host.post("/invitations/find", { email: guest.email.split("@")[0] }), 400)
})

test("an uploaded picture shows to others, at an address of its own", async () => {
  await ok(guest.send("PUT", "/me/avatar", PNG, { "Content-Type": "image/png" }))
  const { image } = (await find(host, guest.email))!
  expect(image).toMatch(/^\/api\/avatars\/[\da-f]{16}$/)
  const answer = await host.get(image!.slice(4))
  expect(answer.status).toBe(200)
  expect(answer.headers.get("content-type")).toBe("image/png")
  expect(answer.headers.get("cache-control")).toMatch(/^private/)
  expect(Buffer.from(await answer.arrayBuffer())).toEqual(PNG)
  for (const wrong of ["0".repeat(16), "%25", "x", image!.slice(-16, -1)]) await refused(host.get(`/avatars/${wrong}`), 404)
  await gone(guest.del("/me/avatar"))
  await refused(host.get(image!.slice(4)), 404)
  expect((await find(host, guest.email))!.image).toBeNull()
})

test("nobody can look up long lists of addresses", async () => {
  for (let i = 0; i < 100; i++) await find(host, `${i}@example.com`)
  await refused(host.post("/invitations/find", { email: guest.email }), 422)
})

test("an invitation shows the host, who's in it and what it has", async () => {
  expect(await waiting(guest)).toEqual([])
  await gone(invite(guest))
  await gone(invite(guest)) // again: still one
  const [found, ...others] = await waiting(guest)
  expect(others).toEqual([])
  expect(found).toMatchObject({ id, name: "Trip", people: [{ name: "Test person", image: null }], dayCount: 3 })
  expect(found.categories.map((c) => c.placeCount)).toEqual([1, 2, 1, 0])
  expect(JSON.stringify(found)).not.toContain(host.email)
  const other = await signUp(t)
  await gone(invite(other))
  await gone(accept(other))
  expect((await waiting(guest))[0].people).toHaveLength(2)
})

test("the first invitation makes it a group for the host, before anyone joins", async () => {
  expect((await list(host)).itineraries[0].role).toBeUndefined()
  await gone(invite(guest))
  expect((await list(host)).itineraries).toMatchObject([{ id, role: "host" }])
})

test("being invited opens nothing until it's accepted", async () => {
  await gone(invite(guest))
  await refused(guest.get(`/itineraries/${id}`), 404)
  await refused(guest.patch(`/itineraries/${id}`, { name: "Mine" }), 404)
  await refused(guest.patch("/me/settings", { currentItineraryId: id }), 404)
  expect((await list(guest)).itineraries).toEqual([])
  await gone(accept(guest))
  await gone(accept(guest)) // again changes nothing
  expect(await waiting(guest)).toEqual([])
  expect((await list(guest)).itineraries).toMatchObject([{ id, role: "guest" }])
  expect((await list(host)).itineraries).toMatchObject([{ id, role: "host" }])
})

test("a guest changes the same trip as the host, and keeps their own tab", async () => {
  await gone(invite(guest))
  await gone(accept(guest))
  const place = aPlace()
  await ok(guest.post(`/itineraries/${id}/places`, { place }), 201)
  await ok(host.post(`/itineraries/${id}/categories`, aCategory({ id: "museums" })), 201)
  expect((await read(host, id)).places.map((p) => p.id)).toContain(place.id)
  expect((await read(guest, id)).categories.map((c) => c.id)).toContain("museums")

  expect((await read(guest, id)).display).toEqual(FIRST_DISPLAY)
  await ok(guest.patch(`/itineraries/${id}`, { display: { view: "stay" } }))
  expect((await read(guest, id)).display).toEqual({ ...FIRST_DISPLAY, view: "stay" })
  expect((await read(host, id)).display).toEqual(fullTrip().display)
  await ok(guest.patch("/me/settings", { currentItineraryId: id }))
  expect((await getMe(guest)).settings.currentItineraryId).toBe(id)
})

test("shows who is in it, and who has it open now", async () => {
  const here = async (who: Person) => (await ok<MemberList>(who.post(`/itineraries/${id}/here`, {}))).people
  await gone(invite(guest))
  await refused(guest.post(`/itineraries/${id}/here`, {}), 404)
  // Only the host is told who is invited.
  expect(await here(host)).toEqual([{ name: "Test person", image: null, isActive: true }, { name: "Test person", image: null, isActive: false, isInvited: true }])
  const other = await signUp(t)
  await gone(invite(other))
  await gone(accept(guest))
  // Having it open isn't a change to it.
  const before = (await read(host, id)).updatedAt
  expect(await here(guest)).toHaveLength(2)
  await ok(other.post("/auth/delete-user", { password: PASSWORD }))
  await t.db.delete(presence).where(eq(presence.userId, guest.id))
  await t.db.update(user).set({ name: "Gus" }).where(eq(user.id, guest.id))
  expect(await here(host)).toMatchObject([{ isActive: true }, { name: "Gus", isActive: false }])
  expect(await here(guest)).toMatchObject([{ isActive: true }, { name: "Gus", isActive: true }])
  await t.db.update(presence).set({ seenAt: new Date(Date.now() - 60_000) }).where(eq(presence.userId, host.id))
  expect(await here(guest)).toMatchObject([{ isActive: false }, { name: "Gus", isActive: true }])
  expect((await read(host, id)).updatedAt).toBe(before)
})

test("the version moves for what the others have to load, and only people in it get it", async () => {
  const version = async (who: Person) => (await ok<ItineraryVersion>(who.get(`/itineraries/${id}/version`))).updatedAt
  await gone(invite(guest))
  await refused(guest.get(`/itineraries/${id}/version`), 404)
  await gone(accept(guest))
  const before = await version(host)
  expect(before).toBe((await read(host, id)).updatedAt)
  // Which tab a guest looks at is only theirs.
  await ok(guest.patch(`/itineraries/${id}`, { display: { view: "days" } }))
  expect(await version(host)).toBe(before)
  await ok(guest.patch(`/itineraries/${id}`, { name: "Kyoto" }))
  expect((await version(host)) > before).toBe(true)
  expect(await version(guest)).toBe(await version(host))
  await ok(guest.del(`/itineraries/${id}`))
  await refused(guest.get(`/itineraries/${id}/version`), 404)
})

test("only the host can stop sharing, and then everyone else is out", async () => {
  const other = await signUp(t)
  await gone(invite(guest))
  await gone(accept(guest))
  await gone(invite(other))
  const { code } = await ok<JoinCode>(host.post("/invitations/code", { itineraryId: id }))
  await ok(guest.patch("/me/settings", { currentItineraryId: id }))
  await ok(host.patch("/me/settings", { currentItineraryId: id }))
  await refused(guest.del(`/itineraries/${id}/people`), 404)
  expect((await list(guest)).itineraries).toHaveLength(1)
  const before = contents(await read(host, id))

  await gone(host.del(`/itineraries/${id}/people`))
  await gone(host.del(`/itineraries/${id}/people`)) // again changes nothing
  await refused(guest.get(`/itineraries/${id}`), 404)
  await refused(guest.patch(`/itineraries/${id}`, { name: "Mine" }), 404)
  expect((await getMe(guest)).settings.currentItineraryId).toBeNull()
  expect((await getMe(host)).settings.currentItineraryId).toBe(id)
  await refused(accept(other), 404)
  await refused(guest.post("/invitations/code/join", { code }), 404)
  expect((await list(host)).itineraries[0].role).toBeUndefined()
  expect(contents(await read(host, id))).toEqual(before)
})

test("the host's app hears that it's alone again, however the others went", async () => {
  const version = async () => (await ok<ItineraryVersion>(host.get(`/itineraries/${id}/version`))).updatedAt
  const alone = async (how: () => Promise<unknown>) => {
    const before = await version()
    await how()
    expect((await version()) > before).toBe(true)
    expect((await list(host)).itineraries[0].role).toBeUndefined()
  }
  await gone(invite(guest))
  await alone(() => gone(guest.del(`/invitations/${id}`)))
  await gone(invite(guest))
  await gone(accept(guest))
  await alone(() => ok(guest.del(`/itineraries/${id}`)))
  await gone(invite(guest))
  await alone(() => gone(host.del(`/itineraries/${id}/people`)))
  // One that isn't theirs, or that they already declined, moves nothing.
  const before = await version()
  await gone(guest.del(`/invitations/${id}`))
  expect(await version()).toBe(before)
})

test("an invitation can be declined, but not one that was accepted or is someone else's", async () => {
  const other = await signUp(t)
  await gone(invite(guest))
  await gone(other.del(`/invitations/${id}`))
  expect(await waiting(guest)).toHaveLength(1)
  await gone(guest.del(`/invitations/${id}`))
  await gone(guest.del(`/invitations/${id}`))
  expect(await waiting(guest)).toEqual([])
  await refused(accept(guest), 404)
  expect((await list(host)).itineraries[0].role).toBeUndefined()
  // Its place is free again, also for them.
  await gone(invite(guest))
  await gone(accept(guest))
  await gone(guest.del(`/invitations/${id}`))
  expect((await list(guest)).itineraries).toMatchObject([{ id, role: "guest" }])
})

test("only the host can invite", async () => {
  const other = await signUp(t)
  await refused(invite(other, guest), 404)
  await gone(invite(guest))
  await gone(accept(guest))
  await refused(invite(other, guest), 404)
  expect(await waiting(other)).toEqual([])
  await refused(accept(other), 404)
  await refused(accept(other, uid()), 404)
  await refused(host.post("/invitations", { itineraryId: id, email: "nobody@example.com" }), 404)
  await refused(host.post("/invitations", { itineraryId: id, email: host.email }), 404)
})

test("only so many people fit, those invited included", async () => {
  for (let i = 1; i < LIMITS.people; i++) await gone(invite(await signUp(t)))
  await refused(invite(guest), 422)
})

test("a guest who deletes it only leaves", async () => {
  await gone(invite(guest))
  await gone(accept(guest))
  const own = await newItinerary(guest)
  await ok(guest.patch("/me/settings", { currentItineraryId: id }))
  expect(await ok(guest.del(`/itineraries/${id}`))).toEqual({ currentId: own.id })
  await refused(guest.get(`/itineraries/${id}`), 404)
  await refused(accept(guest), 404)
  expect(contents(await read(host, id))).toEqual(fullTrip())
})

test("it's gone for everyone when the host deletes it", async () => {
  const other = await signUp(t)
  await gone(invite(guest))
  await gone(accept(guest))
  await gone(invite(other))
  await ok(host.del(`/itineraries/${id}`))
  await refused(guest.get(`/itineraries/${id}`), 404)
  expect((await list(guest)).itineraries).toEqual([])
  expect(await waiting(other)).toEqual([])
})

const codeOf = (who: Person) => ok<JoinCode>(who.post("/invitations/code", { itineraryId: id }))
const look = (who: Person, code: string) => who.post("/invitations/code/look", { code })
const joinWith = (who: Person, code: string) => who.post("/invitations/code/join", { code })

test("someone signed out can look at a code, and still can't join or open the trip", async () => {
  const { code } = await codeOf(host)
  const visitor = browser(t)
  expect(await ok<LookedUp>(visitor.post("/invitations/code/look", { code }))).toMatchObject({ invitation: { id, name: "Trip", people: [{ name: "Test person" }] } })
  await refused(visitor.post("/invitations/code/join", { code }), 401)
  await refused(visitor.get(`/itineraries/${id}`), 401)
  await refused(visitor.post("/invitations/code/join", { itineraryId: id }), 401)
})

test("joining needs the code: a trip id alone isn't enough", async () => {
  await codeOf(host)
  await refused(guest.post("/invitations/code/join", { itineraryId: id }), 400)
  await refused(guest.get(`/itineraries/${id}`), 404)
})

test("a code lets someone in who wasn't invited", async () => {
  const { code, endsAt } = await codeOf(host)
  expect(code).toMatch(/^[2-9A-HJ-NP-Z]{6}$/)
  expect(new Date(endsAt).getTime() - Date.now()).toBeLessThanOrEqual(86_400_000)
  expect((await codeOf(host)).code).toBe(code) // the same one, which may be shared already
  expect((await list(host)).itineraries[0].role).toBe("host")
  expect(await ok<LookedUp>(look(guest, code.toLowerCase()))).toMatchObject({ invitation: { id, name: "Trip", people: [{ name: "Test person" }] } })
  await refused(guest.get(`/itineraries/${id}`), 404) // looking isn't joining
  await gone(joinWith(guest, code))
  await gone(joinWith(guest, code))
  await gone(joinWith(host, code))
  expect((await list(guest)).itineraries).toMatchObject([{ id, role: "guest" }])
  expect((await list(host)).itineraries).toMatchObject([{ id, role: "host" }])
})

test("a code someone was also invited to join with uses up one place", async () => {
  await gone(invite(guest))
  await gone(joinWith(guest, (await codeOf(host)).code))
  expect(await waiting(guest)).toEqual([])
})

test("only the host gets the code", async () => {
  await refused(guest.post("/invitations/code", { itineraryId: id }), 404)
  await gone(joinWith(guest, (await codeOf(host)).code))
  await refused(guest.post("/invitations/code", { itineraryId: id }), 404)
})

test("a code that ended doesn't work, and makes place for another", async () => {
  const { code } = await codeOf(host)
  await t.db.update(joinCode).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(joinCode.itineraryId, id))
  expect(await ok<LookedUp>(look(guest, code))).toEqual({ invitation: null })
  await refused(joinWith(guest, code), 404)
  expect(await ok<LookedUp>(look(guest, code))).toEqual({ invitation: null })
  expect((await list(host)).itineraries[0].role).toBeUndefined()
  expect((await codeOf(host)).code).not.toBe(code)
})

test("a code doesn't let in more people than fit", async () => {
  const { code } = await codeOf(host)
  for (let i = 1; i < LIMITS.people; i++) await gone(joinWith(await signUp(t), code))
  await refused(joinWith(guest, code), 422)
})

test("guessing codes stops soon, also many at once, and right ones don't count", async () => {
  const { code } = await codeOf(host)
  for (let i = 0; i < 25; i++) await ok(look(guest, code))
  const answers = await Promise.all(Array.from({ length: 30 }, () => look(guest, "000000")))
  expect(answers.filter((a) => a.status === 200)).toHaveLength(20)
  expect(await Promise.all(answers.filter((a) => a.status === 200).map((a) => a.json()))).toEqual(Array.from({ length: 20 }, () => ({ invitation: null })))
  // Not even with the right one, or they could go on.
  await refused(look(guest, code), 422)
  await refused(joinWith(guest, code), 422)
})

test("signed-out lookups stop at the minute limit, with Retry-After, and another network still can", async () => {
  const { code } = await codeOf(host)
  const visitor = browser(t)
  for (let i = 0; i < LOOK_MINUTE; i++) expect(await ok<LookedUp>(visitor.post("/invitations/code/look", { code }))).toMatchObject({ invitation: { id } })
  const blocked = await visitor.post("/invitations/code/look", { code })
  await refused(blocked, 429)
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0)
  expect(await ok<LookedUp>(browser(t).post("/invitations/code/look", { code }))).toMatchObject({ invitation: { id } })
})

test("signed-in lookups are limited per person, more generously than signed-out ones", async () => {
  const { code } = await codeOf(host)
  for (let i = 0; i < LOOK_MINUTE + 1; i++) expect(await ok<LookedUp>(look(guest, code))).toMatchObject({ invitation: { id } })
})

test("found and missing lookups have the same shape and similar timing", async () => {
  const { code } = await codeOf(host)
  const visitor = browser(t)
  const foundAt = Date.now()
  const found = await ok<LookedUp>(visitor.post("/invitations/code/look", { code }))
  const foundMs = Date.now() - foundAt
  const missedAt = Date.now()
  const missed = await ok<LookedUp>(visitor.post("/invitations/code/look", { code: "000000" }))
  const missedMs = Date.now() - missedAt
  expect(Object.keys(found)).toEqual(["invitation"])
  expect(Object.keys(missed)).toEqual(["invitation"])
  expect(found.invitation).toMatchObject({ id })
  expect(missed).toEqual({ invitation: null })
  expect(foundMs).toBeGreaterThanOrEqual(LOOK_MS - 5)
  expect(missedMs).toBeGreaterThanOrEqual(LOOK_MS - 5)
  expect(Math.abs(foundMs - missedMs)).toBeLessThan(150)
})

test("only failed lookups fill the global ceiling, and a real invite still opens", async () => {
  const { code } = await codeOf(host)
  const hour = new Date().toISOString().slice(0, 13)
  await t.db.insert(usage).values({ key: "join-look-failed", period: hour, count: LOOK_FAILED_HOUR }).onConflictDoUpdate({ target: [usage.key, usage.period], set: { count: LOOK_FAILED_HOUR, at: sql`now()` } })
  const visitor = browser(t)
  await refused(visitor.post("/invitations/code/look", { code: "000000" }), 429)
  expect(await ok<LookedUp>(visitor.post("/invitations/code/look", { code }))).toMatchObject({ invitation: { id } })
  await t.db.delete(usage).where(eq(usage.key, "join-look-failed"))
})
