/** Following a shared trip: asking for its version, and asking less once changes are heard at once. */
import { afterEach, beforeEach, expect, test, vi } from "vitest"

const catchUp = vi.fn(async (_id: string) => true)
type Heard = { changed: () => void; listening: (is: boolean) => void }
let heard: Heard
let page: { hidden: boolean; addEventListener: () => void; removeEventListener: () => void }
const stopListening = vi.fn()
vi.mock("../src/lib/library.js", () => ({ catchUp: (id: string) => catchUp(id) }))
vi.mock("../src/lib/push.js", () => ({ listen: (_ticket: unknown, h: Heard) => ((heard = h), stopListening) }))
vi.mock("../src/lib/api.js", () => ({ getLive: async () => ({ live: null }) }))

beforeEach(() => {
  vi.useFakeTimers()
  catchUp.mockClear()
  stopListening.mockClear()
  const none = () => {}
  page = { hidden: false, addEventListener: none, removeEventListener: none }
  vi.stubGlobal("document", page)
  vi.stubGlobal("window", globalThis)
  vi.stubGlobal("addEventListener", none)
  vi.stubGlobal("removeEventListener", none)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// The name is put together here, so that the checks for the server don't read the browser's files.
const NAME = "live"
const follow = async () => ((await import(/* @vite-ignore */ `../src/lib/${NAME}.ts`)) as { followTrip: (id: string) => () => void }).followTrip("a")

test("asks every few seconds, and rarely once it hears changes at once", async () => {
  const stop = await follow()
  await vi.advanceTimersByTimeAsync(0)
  expect(catchUp).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(catchUp).toHaveBeenCalledTimes(3)

  heard.listening(true) // looks at once, for what changed before it listened
  await vi.advanceTimersByTimeAsync(0)
  expect(catchUp).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(29_000)
  expect(catchUp).toHaveBeenCalledTimes(4)
  heard.changed()
  await vi.advanceTimersByTimeAsync(0)
  expect(catchUp).toHaveBeenCalledTimes(5)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(catchUp).toHaveBeenCalledTimes(6)

  heard.listening(false) // the connection is gone: as before
  await vi.advanceTimersByTimeAsync(5_000)
  expect(catchUp).toHaveBeenCalledTimes(9)

  stop()
  expect(stopListening).toHaveBeenCalledOnce()
  heard.changed()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(catchUp).toHaveBeenCalledTimes(9)
})

test("a change heard while it's still loading the last one is looked at too", async () => {
  let loaded = (_: boolean) => {}
  catchUp.mockImplementationOnce(() => new Promise<boolean>((done) => (loaded = done)))
  const stop = await follow()
  heard.listening(true)
  heard.changed()
  heard.changed()
  expect(catchUp).toHaveBeenCalledTimes(1)
  loaded(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(catchUp).toHaveBeenCalledTimes(2)
  stop()
})

test("in the background it doesn't load anything, whatever it hears", async () => {
  const stop = await follow()
  await vi.advanceTimersByTimeAsync(0)
  page.hidden = true
  heard.changed()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(catchUp).toHaveBeenCalledTimes(1)
  stop()
})
