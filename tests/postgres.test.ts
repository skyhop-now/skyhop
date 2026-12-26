/**
 * What only a real Postgres shows: requests that overlap, and rows that go when their owner does.
 * TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run tests/postgres.test.ts
 */
import { eq, sql } from "drizzle-orm"
import { beforeAll, describe, expect, it } from "vitest"
import type { Tx } from "../server/db/client.js"
import { subscription, user } from "../server/db/schema.js"
import type { FullItinerary, JoinCode } from "../shared/api.js"
import { PASSWORD, aDay, aLeg, aPlace, browser, contents, dayOf, fullTrip, getMe, gone, list, makeApp, newItinerary, ok, pause, read, refused, signUp, uid, type Person, type TestApp } from "./helpers.js"

const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i))

describe.skipIf(!process.env.TEST_DATABASE_URL)("on real Postgres", () => {
  let t: TestApp
  beforeAll(async () => {
    t = await makeApp()
  })
  const count = async (query: ReturnType<typeof sql>) => Number(((await t.db.execute(query)) as unknown as { rows: { n: string }[] }).rows[0].n)

  it("is up", async () => {
    expect(await ok(browser(t).get("/health"))).toEqual({ ok: true })
  })

  it("makes one account when the same email signs up twice at once", async () => {
    const name = uid()
    const answers = await Promise.all(
      [`${name}@example.com`, `${name.toUpperCase()}@Example.com`].map((email) => browser(t).post("/auth/sign-up/email", { name: "Test person", email, password: PASSWORD })),
    )
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1)
    expect(await count(sql`select count(*) n from "user" where lower(email) = ${`${name}@example.com`}`)).toBe(1)
  })

  it("signs out and back in", async () => {
    const who = await signUp(t)
    await ok(who.post("/auth/sign-out", {}))
    await refused(who.get("/me"), 401)
    await ok(who.post("/auth/sign-in/email", { email: who.email, password: PASSWORD }))
    expect((await getMe(who)).user.email).toBe(who.email)
  })

  it("gives back a whole trip as it was saved", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    expect(contents(await read(who, id))).toEqual(fullTrip())
    await ok(who.patch(`/itineraries/${id}`, { name: "Kyoto" }))
    expect((await read(who, id)).name).toBe("Kyoto")
  })

  it("creates an itinerary once when it's sent several times at once", async () => {
    const who = await signUp(t)
    const id = uid()
    const answers = await Promise.all(times(5, () => who.post("/itineraries", { id, name: "Trip", trip: fullTrip() })))
    expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201])
    expect(contents(await read(who, id))).toEqual(fullTrip())
  })

  it("keeps every place and stop added at the same moment", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const day = aDay()
    await ok(who.post(`/itineraries/${id}/days`, day), 201)
    const places = times(12, () => aPlace())
    await Promise.all(places.map((place) => ok(who.post(`/itineraries/${id}/places`, { place, dayIds: [day.id] }), 201)))
    const ids = places.map((p) => p.id).sort()
    const trip = await read(who, id)
    expect(trip.places.map((p) => p.id).sort()).toEqual(ids)
    expect(trip.days[0].placeIds.toSorted()).toEqual(ids)
  })

  it("takes a deleted place off its days and routes", async () => {
    const who = await signUp(t)
    const { id } = await newItinerary(who)
    const day = aDay()
    const [a, b, c] = times(3, () => aPlace())
    await ok(who.post(`/itineraries/${id}/days`, day), 201)
    for (const place of [a, b, c]) await ok(who.post(`/itineraries/${id}/places`, { place, dayIds: [day.id] }), 201)
    await ok(who.put(`/itineraries/${id}/days/${day.id}/route`, { placeIds: [c.id, b.id, a.id], legs: [aLeg(c.id, b.id), aLeg(b.id, a.id)] }))
    expect((await dayOf(who, id, day.id)).placeIds).toEqual([c.id, b.id, a.id])
    await gone(who.del(`/itineraries/${id}/places/${b.id}`))
    expect((await dayOf(who, id, day.id)).placeIds).toEqual([c.id, a.id])
    expect(await count(sql`select count(*) n from travel_leg where itinerary_id = ${id} and ${b.id} in (from_id, to_id)`)).toBe(0)
  })

  it("opens, changes and deletes the same itineraries at once", async () => {
    const who = await signUp(t)
    for (let round = 0; round < 8; round++) {
      const ids = await Promise.all(times(4, async () => (await newItinerary(who)).id))
      const answers = await Promise.all(
        ids.slice(1).flatMap((id) => [
          who.patch("/me/settings", { currentItineraryId: id }),
          who.del(`/itineraries/${id}`),
          who.patch("/me/settings", { currentItineraryId: id, sidebarWidth: 300 }),
          who.patch(`/itineraries/${id}`, { name: "Changed" }),
        ]),
      )
      for (const { status } of answers) expect([200, 404]).toContain(status)
      const { currentId, itineraries } = await list(who)
      expect(itineraries.map((i) => i.id)).toContain(currentId)
    }
  })

  it("deletes the last two itineraries at once", async () => {
    const who = await signUp(t)
    const made: FullItinerary[] = []
    for (let i = 0; i < 2; i++) made.push(await newItinerary(who))
    for (const { id } of (await list(who)).itineraries) if (!made.some((m) => m.id === id)) await ok(who.del(`/itineraries/${id}`))
    const answers = await Promise.all(made.map(({ id }) => who.del(`/itineraries/${id}`)))
    expect(answers.map((r) => r.status)).toEqual([200, 200])
    expect(await list(who)).toEqual({ currentId: null, itineraries: [] })
  })

  // Supabase's Data API lets anyone in as one of these two roles, and gives them every right on new tables.
  it.each(["anon", "authenticated"])("shows and gives nothing to Supabase's %s role", async (name) => {
    const who = await signUp(t)
    const { id } = await newItinerary(who, fullTrip())
    await ok(who.patch("/me/settings", { language: "zh" }))
    const role = sql.identifier(`skyhop_test_${name}`)
    await t.db.execute(sql`do $$ begin create role ${role} nologin; exception when duplicate_object or unique_violation then null; end $$`)
    await t.db.execute(sql`grant ${role} to current_user`)
    await t.db.execute(sql`grant usage on schema public to ${role}`)
    await t.db.execute(sql`grant all on all tables in schema public to ${role}`)
    const as = <T>(run: (tx: Tx) => Promise<T>) =>
      t.db.transaction(async (tx) => {
        await tx.execute(sql`set local role ${role}`)
        return run(tx)
      })
    const rows = (result: unknown) => result as { rows: Record<string, string>[]; rowCount: number }

    const columns = rows(await t.db.execute(sql`select table_name, min(column_name) as col from information_schema.columns where table_schema = 'public' group by 1`)).rows
    expect(columns.length).toBeGreaterThan(10)
    for (const { table_name, col } of columns) {
      const [table, column] = [sql.identifier(table_name), sql.identifier(col)]
      expect(rows(await as((tx) => tx.execute(sql`select * from ${table}`))).rowCount, table_name).toBe(0)
      expect(rows(await as((tx) => tx.execute(sql`update ${table} set ${column} = ${column}`))).rowCount, table_name).toBe(0)
      expect(rows(await as((tx) => tx.execute(sql`delete from ${table}`))).rowCount, table_name).toBe(0)
    }
    const adding = as((tx) => tx.insert(user).values({ id: uid(), name: "x", email: `${uid()}@example.com` }))
    await expect(adding).rejects.toMatchObject({ cause: { message: expect.stringContaining("row-level security") } })

    // Meanwhile the owner sees and changes everything as usual.
    expect(contents(await read(who, id))).toEqual(fullTrip())
    await ok(who.patch(`/itineraries/${id}`, { name: "Still mine" }))
    expect((await getMe(who)).settings.language).toBe("zh")
  })

  it("deletes everything someone had with their account, and nothing of anyone else's", async () => {
    const [who, other] = [await signUp(t), await signUp(t)]
    const [mine, theirs] = [await newItinerary(who, fullTrip()), await newItinerary(other, fullTrip())]
    await refused(other.get(`/itineraries/${mine.id}`), 404)
    await ok(who.post("/auth/delete-user", { password: PASSWORD }))
    await refused(who.get("/me"), 401)
    expect(await count(sql`select count(*) n from "user" where id = ${who.id}`)).toBe(0)
    for (const table of ["session", "account", "user_settings", "avatar", "itinerary"]) {
      expect(await count(sql`select count(*) n from ${sql.identifier(table)} where user_id = ${who.id}`), table).toBe(0)
    }
    for (const table of ["category", "place", "day", "day_stop", "travel_leg"]) {
      expect(await count(sql`select count(*) n from ${sql.identifier(table)} where itinerary_id = ${mine.id}`), table).toBe(0)
    }
    expect(contents(await read(other, theirs.id))).toEqual(fullTrip())
  })

  it("refuses a join that waited while the host's plan ended", async () => {
    const was = process.env.SKYHOP_PLANS
    process.env.SKYHOP_PLANS = "on"
    try {
      const host = await signUp(t)
      await t.db.insert(subscription).values({ userId: host.id, plan: "plus" })
      const { id } = await newItinerary(host)
      const invited = await signUp(t)
      const coded = await signUp(t)
      await gone(host.post("/invitations", { itineraryId: id, email: invited.email }))
      const { code } = await ok<JoinCode>(host.post("/invitations/code", { itineraryId: id }))

      const waitingOnLock = async () =>
        (await count(sql`select count(*) n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)) > 0

      /** Holds the host's row as syncPlan does, ends the plan, then lets the join go. */
      const whilePlanEnds = async (joining: Promise<Response>, end: (tx: Tx) => Promise<unknown>) => {
        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        let locked!: () => void
        const ready = new Promise<void>((resolve) => {
          locked = resolve
        })
        const ending = t.db.transaction(async (tx) => {
          await tx.select({ id: user.id }).from(user).where(eq(user.id, host.id)).for("no key update")
          locked()
          await held
          await end(tx)
        })
        await ready
        let done = false
        const answer = joining.then((res) => {
          done = true
          return res
        })
        const started = Date.now()
        while (!done && Date.now() - started < 2_000) {
          if (await waitingOnLock()) break
          await pause(20)
        }
        // Without the host's lock the join would finish here, still seeing the old plan.
        expect(done).toBe(false)
        release()
        await ending
        return answer
      }

      await refused(
        whilePlanEnds(invited.post(`/invitations/${id}/accept`, {}), (tx) => tx.delete(subscription).where(eq(subscription.userId, host.id))),
        422,
      )
      expect((await list(invited)).itineraries).toEqual([])

      await t.db.insert(subscription).values({ userId: host.id, plan: "plus" })
      await refused(
        whilePlanEnds(coded.post("/invitations/code/join", { code }), (tx) => tx.delete(subscription).where(eq(subscription.userId, host.id))),
        422,
      )
      expect((await list(coded)).itineraries).toEqual([])
    } finally {
      if (was === undefined) delete process.env.SKYHOP_PLANS
      else process.env.SKYHOP_PLANS = was
    }
  })

  it("refuses a join that waited while the host went from Premium to Plus and the trip was full", async () => {
    const was = process.env.SKYHOP_PLANS
    process.env.SKYHOP_PLANS = "on"
    try {
      const host = await signUp(t)
      await t.db.insert(subscription).values({ userId: host.id, plan: "premium" })
      const { id } = await newItinerary(host)
      const guests: Person[] = []
      for (let i = 0; i < 4; i++) {
        guests.push(await signUp(t))
        await gone(host.post("/invitations", { itineraryId: id, email: guests[i].email }))
        await gone(guests[i].post(`/invitations/${id}/accept`, {}))
      }
      const late = await signUp(t)
      await gone(host.post("/invitations", { itineraryId: id, email: late.email }))

      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let locked!: () => void
      const ready = new Promise<void>((resolve) => {
        locked = resolve
      })
      const ending = t.db.transaction(async (tx) => {
        await tx.select({ id: user.id }).from(user).where(eq(user.id, host.id)).for("no key update")
        locked()
        await held
        await tx.update(subscription).set({ plan: "plus" }).where(eq(subscription.userId, host.id))
      })
      await ready
      let done = false
      const joining = late.post(`/invitations/${id}/accept`, {}).then((res) => {
        done = true
        return res
      })
      const started = Date.now()
      while (!done && Date.now() - started < 2_000) {
        if ((await count(sql`select count(*) n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)) > 0) break
        await pause(20)
      }
      expect(done).toBe(false)
      release()
      await ending
      await refused(joining, 422)
      expect((await list(late)).itineraries).toEqual([])
    } finally {
      if (was === undefined) delete process.env.SKYHOP_PLANS
      else process.env.SKYHOP_PLANS = was
    }
  })
})
