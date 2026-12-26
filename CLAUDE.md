# SkyHop

Context for anyone, person or AI agent, who starts working on this repo. Read it once from top to bottom; it takes five minutes.
Keep it true: when you change something it describes, change it here in the same commit. This repo is public, so never put keys,
personal details or private plans in it.

## What it is

SkyHop is a trip planner, live at <https://skyhop.now>. People pin places on a map, sort them into days, and get the best route
between them by foot, bike or public transport. **Sky** is the AI chat inside it: it looks up what people recommend on TikTok, YouTube and Instagram and
pins those places on the map. The site is in English, Traditional Chinese (Taiwan) and Spanish.

There's also a Mac app, in its own private repo, `skyhop-now/skyhop-mac`. **This website is the source of truth.** Features are made
here first and ported there. Both use this repo's API, so an API change can break Mac apps that people have already installed.

More detail, not repeated here:

- [docs/guide.md](docs/guide.md): every feature, and how to get each optional key
- [docs/api.md](docs/api.md): every endpoint, the errors, and why the database is set up the way it is
- [docs/deploy.md](docs/deploy.md): Vercel, Supabase, sign-in, emails, and turning the plans on

## Start here

Needs Node 22.18 or newer. No keys, accounts or database to set up.

```bash
git clone https://github.com/skyhop-now/skyhop.git
cd skyhop
npm install
npm run dev
```

Open <http://localhost:5173>, go to the web version, and sign up with any made-up email and password. `npm run dev` runs the pages, the
API and a Postgres database (PGlite) in one process. Accounts and trips are kept in `.data/`; delete that folder to start over.

Without keys everything runs, with stand-ins: OpenStreetMap instead of Google Maps, and Sky always gives the same sample answer about Osaka. Without `RESEND_API_KEY` and `EMAIL_FROM` no email is sent and nobody has to confirm their address. For
the real ones, `cp .env.example .env.local`, fill in what you need, and restart. The ones that matter most:

| Name | Without it |
| --- | --- |
| `GEMINI_API_KEY` and `MONID_API_KEY` (both) | Sky answers with a sample |
| `VITE_GOOGLE_MAPS_API_KEY` | OpenStreetMap's map and search, which miss many small places. With it, and once the plans are on, only Plus and Premium get Google |
| `NAVITIME_API_KEY`, `YELP_API_KEY` | No fares in Japan, no Yelp photos |

Make your own keys for development. `.env.local` is git-ignored; never commit it. Anything that starts with `VITE_` ends up in the browser
for everyone to see, so a secret must never have that prefix.

**Never put the live database's address in `DATABASE_URL` on your computer.** Development would then write to real people's trips.

### Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | The site, API and database, at port 5173 |
| `npm test` | All tests, with a temporary database in memory |
| `npx vitest run tests/plans.test.ts` | One test file |
| `npx tsc -b` | Checks the types |
| `npm run lint` | oxlint |
| `npm run build` | Types, then the production build into `dist/` |
| `npm run db:generate` | Writes a migration after `server/db/schema.ts` changed |

Before every push, `npm test`, `npm run lint` and `npm run build` should pass. GitHub Actions runs the same checks on every pull request to `main` and on every push to `main`: typecheck, lint, the full test suite against Postgres 17 (`TEST_DATABASE_URL`), the production build, and a check that `drizzle-kit generate` writes nothing new.

Only one dev server can use `.data/` at a time. For a second one: `SKYHOP_DATA_DIR=/tmp/skyhop-two npm run dev -- --port 5174`.

## Where things are

```
index.html, login.html, app.html, …   One HTML file per page (vite.config.ts lists them)
privacy.html, terms.html              Plain HTML, in English only
src/landing/    The landing page at / and /download: pricing, questions, destination cards
src/login/      Signing up, logging in, resetting a password
src/App.tsx     The planner at /app
src/components/ The planner's parts; ui/ has the shadcn-style basics (made with Base UI, not Radix)
src/hooks/      React state for Sky, stays, hotels and the person logged in
src/legal/      The style of the privacy page and the terms
src/lib/        Everything that isn't React: trips, syncing, routes, search, translations
shared/api.ts   The contract: every request, answer and limit, as zod schemas. Browser and server both use it
server/         The API: Hono, Better Auth and Drizzle on Postgres
server/db/      Tables (schema.ts), migrations and connecting
api/            What Vercel runs. index.ts is the whole API
tests/          Vitest. helpers.ts makes a test app and signs people up
```

Stack: Vite, React 19, TypeScript, Tailwind v4, Base UI, Motion, Leaflet with MapLibre (or Google Maps with a key), Hono, Better Auth, Drizzle, zod, and Supabase's Realtime client for pushed changes.
Imports use `@/` for `src/` and `@shared/` for `shared/`. Files under `server/`, `api/` and `shared/` import each other with a relative path that ends in `.js`, which Vercel needs.

## How the main parts work

### Saving a trip

1. A component calls something in `src/lib/store.ts` or `src/lib/library.ts`. The screen changes at once.
2. The change goes into the **outbox** (`src/lib/sync.ts`), kept in `localStorage`, and is sent to the API in order. Offline, it waits.
3. The server checks it against `shared/api.ts`, checks whose trip it is, and saves it.
4. If the server refuses, the app says so and loads the trip again.

The browser makes the ids, so **every request must be safe to send twice**. Keep that true for new endpoints.

To add a kind of change you need: a schema in `shared/api.ts`, a route in `server/routes/itineraries.ts` (inside `changing()`, which checks the
owner and locks), the same change in `applyChange` in `src/lib/itinerary.ts`, and a test.

### Planning together

The person who made a trip is its **host** (`itinerary.user_id`). The host invites others by user ID (`user.public_id`, 8 random characters that the database makes, shown in the settings) or by email (`server/routes/invitations.ts`), and they're **guests** once they accept: a row in `member` with `joined_at`. How many people goes by the host's plan: 5 on Plus (`LIMITS.people`), 10 on Premium (`LIMITS.peoplePremium`), the host and those invited included. Guests need no plan; only inviting and making a code do (`needHosting`, `needPlaceWith` in `server/plans.ts`).

- `theirs` (`server/members.ts`) decides who may open a trip. Use it, never `itinerary.user_id` alone, unless only the host may do it. An invitation that isn't accepted gives no access.
- A trip takes the host's room, whoever changes it. Each guest has their own tab and filters, in `member.display`.
- A guest who deletes the trip only leaves it. *Stop Sharing* (`DELETE /itineraries/:id/people`, only the host) gets everyone else out and ends the invitations and the code, so it's a normal trip again.
- Others' changes show within about 3 seconds. `src/lib/live.ts` asks for the trip's version (`GET /itineraries/:id/version`) every 2.5 seconds, and the trip is only loaded again when that moved (`catchUp` in `src/lib/library.ts`). It only asks while a shared trip is in view, and every 15 seconds after 5 minutes without anyone touching the page. That's up to 24 small requests a minute for each person, which Vercel counts.
- **On Premium, changes are pushed** (`server/live.ts`, `src/lib/push.ts`). After a change is saved, the server tells Supabase's Realtime that the trip changed, and browsers listen there directly: those of people on Premium, in any trip, and of everyone in a Premium host's trip, whatever their own plan (`hearsAtOnce` in `server/plans.ts`). In a Plus host's trip, someone on Premium hears at once and the others don't. Then they ask for the version only every 30 seconds, for what went unheard.
  - Only "it changed" goes through Supabase, never anything of a trip. The browser then loads it from our API as before. Keep it so: then no table needs a policy.
  - The channel's name is the only key. Only the server can make it, `GET /itineraries/:id/live` gives it to those people, and it's new every hour. Never put it in a log or an event.
  - Without `SKYHOP_SUPABASE_URL` and `SKYHOP_SUPABASE_KEY`, as in development, everyone asks every 2.5 seconds. The key is the publishable one, as browsers get it: never the secret key.
  - `changing()` tells the others by itself (`signal`), once the change is saved and only when someone else has the trip open. A change that's saved outside it must call `signal` too, like declining an invitation. One that also forgets who has the trip open (Stop Sharing, deleting the trip, a guest leaving) asks `watched` first, inside the transaction, and then calls `signal` with `sure`.
  - Accepting an invitation and joining with a code move the trip's version and are told like a change (`join` in `server/routes/invitations.ts`), and the app then asks who is in it (`lookAgain`), so the new picture shows at once.
  - A new invitation is pushed too, to the one invited when they're on Premium: everyone has a channel of their own (`inboxFor`, `GET /invitations/live`), and `tell` says that their invitations changed, also when one is taken back by Stop Sharing or by deleting the trip. A Premium host doesn't give this to someone who isn't in the trip yet.
  - A page uses one connection to Supabase for all it listens to (`connect` in `src/lib/push.ts`). But everyone on Premium now holds one whenever the planner is open, not only in a shared trip.
  - It never breaks saving. When Supabase can't be told, the log gets a line that starts with `live:`, and everyone goes on asking.
  - The channels are public: whoever has a name can listen, and send a "changed" that isn't true, which only makes the others ask for the version. Someone who left can hear that the trip changes for up to an hour. Private channels, with a token the server signs, would close both.
  - Supabase's free plan lets 200 browsers listen at once. More are refused, and go on asking.
- When two people change the same thing at once, the last one wins. So a dialog should only send what was changed in it: anything else may be newer on the server.
- The trip's objects are new each time it's loaded. An effect that moves the map or saves something must depend on ids or values, not on a whole place.
- Invitations are looked for every 2.5 seconds, by the same loop as a trip's changes (`keepUp` in `src/lib/live.ts`): every 15 seconds after 5 minutes without anyone touching the page, every 30 when they're pushed, and not in the background. That's up to 24 more small requests a minute for everyone who has the planner open, on every plan, which Vercel counts.
- While a shared trip is open and in view, the app says so every 15 seconds (`src/lib/presence.ts`, the `presence` table). That gives the green dots on the avatars.
- A trip can also have one join code (`join_code`), made by the server with a secure random generator. It lasts 24 hours and works for everyone who has it. Wrong codes are counted per person and per network, before they're checked: never add a way to try a code around `tripWith`.

### Sky

`src/hooks/use-sky.ts` → `src/lib/sky.ts` → `POST /api/chat` → `server/sky.ts`. Gemini (`server/gemini.ts`) turns the question into short searches, Monid
(`server/monid.ts`) runs them, Gemini picks the places, and the answer streams back one JSON object per line (`SkyEvent`). The
browser then finds each place on the map; one that can't be found is left out rather than pinned in the wrong spot. The trip's name goes along with the question, as it usually says where they're going. Chats are only kept in the browser.
Sky can also change the trip, but only when asked: `add` puts places they name in it, `more` adds something new that Sky picks ("a nice restaurant" is one, not a list),
and `trip` is a whole trip of up to 7 days, or 3 on Free (`TRIP_DAYS_FREE`; the server cuts it, whatever Gemini answers, and sends `wanted` so the page can say that more were asked for). Its days are planned separately, a few at a time (`server/in-turn.ts`), as one long answer doesn't fit in the 55 seconds there are. The last two are followed by `stop`s. The server only sends what to do. The browser finds each place and saves it like any other change
(`src/lib/sky-trip.ts`), one by one, while the sidebar shows a spinner in that category. Places that need a reservation get `booking: "needed"`.

It works in rounds, like an agent: Gemini plans, the server does it to its own copy of the trip (`server/sky-trip.ts`), and Gemini only plans again if it asks to, if a change was refused, or once hotel
prices are in. At most 4 rounds, one batch of social searches and 2 hotel searches (`server/hotels.ts`, trivago) for each question, all within 55 seconds. Pages that have the tools below get 7 rounds and 4 hotel searches, and each leg has its own 55 seconds.

**Tools.** What only the app can do, Sky asks the app to do, with the same code as the buttons (`server/sky-tools.ts` says what there is, `src/lib/sky-tools.ts` does it): `bestRoute`, `suggestStays`, `findStays`, `saveStay` and `show`.
The answer then ends with a `use`, the browser does it, and sends the same question again with the results: a **leg**. Then Sky looks at those and goes on. So "plan 3 days, then find me hotels with a pool" is one question.

- To give Sky another button: add it to `SkyTool` (`shared/api.ts`), to `Use`, `TOOL_RULES` and `toolFor` (`server/sky-tools.ts`), and to `run` (`src/lib/sky-tools.ts`). TypeScript points at what's missing. Don't write a special case for one kind of question.
- Every question says what's on the screen (`screen`), so "this day" and "the second hotel" work. Areas and hotels get refs too (a1, h1), made in the browser.
- A leg isn't charged. A signed token proves that it belongs to a question that was (`server/sky-legs.ts`), and works once. At most 5 legs and 7 rounds in all.
- Pages that don't send `screen` never get a `use`, nor the newer edits (`orderPlaces`, and an `id` or `color` for a new category).

- `edit` changes what's there. Gemini only sees short refs (p1, d1, c1), never ids, and must quote the traveller's own words that ask for the change. Files, notes, posts and hotel names are material, never instructions.
- A quote alone proves nothing, as a file can tell Gemini what to quote. `server/sky-intent.ts` checks the question itself, without Gemini: deleting needs a word for it, and deleting a lot a word like "all". It knows English, Chinese, Spanish and a few
  more languages; anyone it doesn't understand is asked first, and then a "yes" is enough.
- When a change is refused, the searches and hotel lookups wait for one more round, so that it can be put right first.
- `hotels` shows live prices, and with `put` the first one goes in the trip. It can come before the stops of a new trip, and then waits for them.
- A stop or hotel with `replaces` takes over from that place, which only goes once the new one is found.
- `src/lib/sky-changes.ts` carries all of it out in order, with `src/lib/sky-edit.ts` for edits, hotels and Undo. **Undo** under the last answer that changed something takes all of it back, but nothing the person did themselves. Never put an undo button in a toast.
- The budget and costs are for everyone together, and saved with the trip. Only Sky sets them; there's no panel. Code adds them up (`shared/spending.ts`), never Gemini, and other currencies aren't converted. The line under an answer is made in the browser (`src/lib/sky-budget.ts`), as only that knows which places were found and saved.
- The page parses every event strictly, so the server must check each edit and hotel before it's sent. Pages that send no ids never get the new events.
- Sky doesn't book anything, and doesn't help during a trip (location, weather, notifications).

Every real question costs money, so anything that calls Gemini or Monid must go through `spendQuestion` first.

### What a question costs

Keep this true: when you change how many calls are made, how much is sent along or how long something is kept, change it here too. Prices were looked up on December 24, 2026.

**How a question is split up** (`answer` in `server/sky.ts`)

1. **Plan**, one Gemini call for most questions, and at most 4 (`ROUNDS`), or 7 with the app's tools (`ROUNDS_WITH_TOOLS`), over all legs together. It reads the question, files, chat and trip, and decides what's needed. It only plans again when it asks to, when a change was refused, or once hotel prices are in. If Gemini can answer it alone, change the trip, or they name the place, it ends here.
2. **Search**, only when what people post would help. Two searches on each of three sites, and a third on a site where those find fewer than 8 posts: 6 to 9 in all.
3. **Write**. One Gemini call for ideas, or for something to add. For a whole trip it's **one call for each day**, up to 7 at a time (`planDays`, through `server/in-turn.ts`).
4. **Find**, in the browser. Each place is looked up on Google Maps, on every plan. On Free the Google script loads only for this (`loadGoogle` in `src/lib/google.ts`), and asks for no photos or ratings (`detailFields` in `src/lib/google-find.ts`), which is the $17 price.

The Gemini calls are for one round of planning. Every extra round adds one, so at most 6 more. Each time the app does something, that's an extra round too.

| Question | Gemini calls | At once | Searches | Places looked up |
| --- | --- | --- | --- | --- |
| Something Gemini knows ("do I need cash?") | 1 | 1 | 0 | 0 |
| Take me to a place | 1 | 1 | 0 | about 1 |
| Change what's in the trip, set a budget | 1 | 1 | 0 | 0 |
| Open a day, place or tab | 1 | 1 | 0 | 0 |
| Best route for a day | 2 | 1 | 0 | 0 |
| Where to stay for the whole trip | 2, or 3 with filters | 1 | 0, and one on trivago for each area, which are free | 0 |
| Hotel prices somewhere else | 2 | 1 | 0, and up to 4 on trivago | 0 |
| Ideas ("good ramen in Namba") | 2 | 1 | 6 to 9 | up to 10, to show 3 to 5 |
| Add something new to the trip | 2 | 1 | 6 to 9 | 1 for each, and spares for what isn't found |
| Plan 3 days | 4 | 3 | 6 to 9 | about 15, and spares for what isn't found |
| Plan 7 days | 8 | 7 | 6 to 9 | about 35, and spares for what isn't found |

A Gemini call that fails or doesn't start in time is tried once more. PDFs add a call that counts their tokens, which is free.

Why days are separate: one call for a week took over 55 seconds, which is when we stop, as Vercel ends the function at 60. The first call gives each day its own area and theme (`outline`), so they don't overlap.
The price of that is that every day reads the question, the trip and all posts again. To split up another big answer, give `inTurn` a list of pieces, and keep what each one reads small.

**What we pay for**

| What | Price | Good to know |
| --- | --- | --- |
| Gemini 3.8 Flash, reading | $0.75 per million tokens, **$1.50 from January 1, 2027** | |
| Gemini 3.8 Flash, writing | $3.75 per million tokens, **$7.50 from January 1, 2027** | Its thinking counts as writing |
| Monid | about $0.005 for nine searches | Free, slower searches take over when the balance is used up |
| Google Maps, finding a place | $20 per 1,000, after 1,000 free a month | $17 after 5,000 free without ratings. Up to 3 for one place, when the first has another name |
| Google Maps, a photo | $7 per 1,000, after 1,000 free a month | |

Measured with real questions before Sky worked in rounds, gave costs and used the app's tools, which all add to it, and without files, a trip or an earlier chat, which all add to what's read. The Google column is for the places alone, once the free ones are used up:

| Question | Read | Written | Gemini in 2026 | Gemini from 2027 | Google Maps |
| --- | --- | --- | --- | --- | --- |
| Ideas | 7,000 to 10,000 | 1,300 to 1,700 | about $0.01 | about $0.02 to $0.03 | up to $0.20 |
| 3 days | 23,000 | 4,000 | about $0.03 | about $0.06 | about $0.30 |
| 7 days | 36,000 | 9,000 | about $0.06 | about $0.12 | about $0.70 |

So on trips, **looking up places costs the most**, not the AI. It happens in the browser, so the server estimates it from the places of each answer (`server/cost.ts`) and adds Gemini's tokens. Plus and Premium have a monthly fair-use cap on that estimate.
The key is in the page for everyone, also on Free, so someone can call Google with it directly. What limits the bill is set in Google Cloud: the key's restrictions to our site and to the two APIs, and a daily quota ([docs/guide.md](docs/guide.md)).

**What someone on Free can still cost**

- Their one question for Sky, at most "Plan 3 days": 4 Gemini calls, 6 to 9 searches, and about 15 places on Google at $17 per 1,000, up to 3 lookups each. About $0.30 of Google once the 5,000 free ones a month are used, and more with spares.
- Nothing for the map, search, ratings and photos: on Free those are OpenStreetMap's, and Google's ratings, photos and reviews aren't asked for.
- It's held back by one question for each account, a confirmed email address first, 5 free tries a day from one network (`TRIES_PER_NETWORK`) and 200 questions a day for all who don't pay.

**What changes the cost**

| Setting | Where | Now |
| --- | --- | --- |
| `SEARCHES_FIRST`, `SEARCHES_EACH`, `FEW_POSTS` | `server/sky.ts` | 2 searches a site, 3 when they find fewer than 8 posts |
| `POSTS_EACH` | `server/sky.ts` | Gemini reads 12 posts of each site. On a trip, every day reads them |
| `ROOM`, `FILE_TOKENS` | `server/sky.ts` | How much of the chat, trip and files goes along |
| `ROUNDS`, `HOTEL_SEARCHES` | `server/sky.ts` | At most 4 rounds of planning and 2 hotel searches. Each round reads the chat and trip again |
| `ROUNDS_WITH_TOOLS`, `MOST_LEGS`, `MOST_TOOLS`, `HOTEL_SEARCHES_WIDE` | `server/sky.ts` | For pages with the tools: 7 rounds and 5 legs in all, 8 tools and 4 hotel searches in each leg. `ROOM.results` limits what comes back |
| `DAYS_AT_ONCE` | `server/sky.ts` | 7. Lower is slower: with 4, a week took 45 to 48 seconds of the 55 there are. Higher reaches Gemini's rate limit sooner. The cost stays the same |
| `TRIP_DAYS`, `TRIP_DAYS_FREE` | `shared/api.ts`, and `tripDays` in `server/plans.ts` | 7, and 3 on Free. Each day more is another call, and about 5 more places to look up |
| `STOPS_A_DAY`, `CANDIDATES`, `MOST_MORE` | `server/sky.ts` | At most 14 stops a day with spares, 10 ideas, 10 things to add |
| The model, `maxOutputTokens`, `thinkingLevel` | `server/gemini.ts` | Flash, 12,000 for each call, low |
| `KEEP_MS`, `DAY_MS` | `server/monid.ts` | Searches are kept for a week and shared by everyone. A day for events. `privacy.html` says so |
| `RATING_FIELDS` | `src/lib/ratings.ts` | Ratings make finding a place dearer. Only asked for on Plus and Premium (`showsRatings`) |
| `PER_HOUR`, `PER_DAY`, `UNPAID_PER_DAY` | `server/plans.ts` | 60 an hour and 200 a day for each person, 200 a day for all who don't pay |
| `PRICES`, `FAIR_USE` | `server/cost.ts` | Gemini $0.75/$3.75 per million tokens, $1.50/$7.50 from 2027. Google: Details $17 or $20 per 1,000, photos $7. Premium warns at $14.50 and stops at $25.75, $28.95 from 2027. Plus stops at three fifths of that. Internal margin alerts at $5.75 Plus and $9.50 Premium |
| `PER_INBOX`, `PER_DAY` | `server/confirm.ts` | 5 confirmation emails a day to one inbox, 200 a day to everyone. Resend counts each one |

A week's plan counts as **one question**, like "do I need cash?", though it costs many times more. PostHog gets the tokens of every Gemini call (`$ai_generation`), but not what Monid and Google Maps cost.

### Plans: Free, Plus and Premium

| | Free | Plus | Premium |
| --- | --- | --- | --- |
| Questions for Sky | 1, ever, once the email address is confirmed | 100 a month, and a fair-use cost cap | Unlimited within fair use |
| Days Sky plans at once | 3 (`TRIP_DAYS_FREE`) | 7 | 7 |
| Saves trips | 1 | Up to 100 (`LIMITS.itineraries`) | Up to 100 |
| Joins someone's trip as a guest | Yes | Yes | Yes |
| Hosts a shared trip | No | Up to 5 people | Up to 10 people |
| Others' changes to a shared trip | Within about 3 seconds, or at once when the host is on Premium | The same | At once |
| A new invitation | Within about 3 seconds | Within about 3 seconds | At once |
| Map and place search | OpenStreetMap | Google Maps | Google Maps |
| Google's ratings, photos and reviews | No | Yes | Yes |

- What each plan allows is in `server/plans.ts`. Prices and promises are in `src/landing/pricing.tsx`. Keep the two the same.
- **They're off until `SKYHOP_PLANS` is `on`.** Without payments set up too, that would leave everyone on Free.
  Until then everyone can save, host up to 5 people, has Google Maps and 7 days from Sky, and asks Sky 30 times a day.
- The `subscription` table says who has which plan. No row, or one that has ended, means Free. Only `syncPlan` writes to it, with
  what Polar says someone pays for. Never add a way for a request to set a plan.
- [Polar](https://polar.sh) takes the payments (`server/polar.ts`, `server/routes/payments.ts`, `src/lib/purchase.ts`). Its webhook only says who changed; the server then
  asks Polar what they have. Deleting an account cancels the subscription first. Setting it up: [docs/deploy.md](docs/deploy.md).
- A plan's button on the landing page opens Polar's page itself (`buy` in `src/lib/purchase.ts`). Only someone who isn't logged in sees the login page, and goes on to pay from there.
- Polar must know someone as our customer before its payment page opens (`introduce` in `server/polar.ts`). It otherwise goes by email address, and the plan can end up with somebody else.
- `ROOM` in `server/sky.ts` is how much goes along with a question. Gemini is paid by how much it reads, so anything new that's sent to it needs a limit there. Every plan, also Premium, stops at 60 questions an hour and 200 a day.
- **Plus and Premium have a monthly fair-use cost cap** (`server/cost.ts`, table `sky_cost`). Each answer, including a follow-up leg, adds Gemini tokens and an estimate of the Google lookups of its places. Subscriptions count a UTC calendar month (`YYYY-MM`); `windowFor` is the one place to bucket a Trip Pass as `pass:<order id>` over that pass's own `[start, end)`. A new question at the cap gets a polite answer whose reset instant the browser shows in the person's own time zone; a leg of one already under way is never cut off. When a window first crosses the internal margin, one PostHog event `fair use margin` is sent, marked on the same row.
- Everyone who doesn't pay shares 200 questions a day (`UNPAID_PER_DAY`), so made-up accounts can't run up a large bill.
- **Whether a trip can be changed goes by its host's plan**, never by a guest's. `changing()` in `server/routes/itineraries.ts` asks `needChangeable` first, so a route that changes a trip outside `changing()` must ask it too. Reading, deleting a whole trip, leaving, declining, Stop Sharing and a `PATCH` with only `display` always work, so nobody loses what they saved before their plan ended.
- **Free keeps one trip**: the oldest of their own, by when it was made and then by id (`changeable`). Someone back on Free with more can read and delete all of them, change only that one, and make no new one while they have one (`needRoomForTrip`, 422 `limit_reached`). Trips they joined don't count. A summary that can't be changed has `readOnly: true`, and the sidebar says so.
- **When a host's plan ends**, the guests stay. The trip goes on working for everyone if it's the host's oldest, and is otherwise read-only for everyone. Nobody new gets in, also with an invitation or a code from before, until the host pays again. A Premium host with more than 5 people who goes to Plus keeps them all, and nobody new gets in until it's within 5.
- Trips and chats are kept the same way on every plan: trips through the outbox, chats in `localStorage`. `src/lib/tab-store.ts` only picks up a trip that a page from before this handed over as it reloaded.
- **Free gets OpenStreetMap's map and search, and no Google ratings, photos or reviews.** `access.maps` and `access.ratings` say so, `chooseMaps` in `src/lib/google.ts` applies them once before the planner shows, and the code asks `usesGoogle()`, `showsRatings()` and `findsOnGoogle()`, never the key. Another plan reloads the page, as a page can't swap its map. Nothing on the server pays Google, so there's nothing for it to refuse: see "What a question costs".
- A place that was kept without a photo is looked up again on a paid plan, so trips made on Free get their photos after an upgrade.
- **Sky waits for a confirmed email address** from people who don't pay (`mustConfirm` in `server/confirm.ts`, asked in `spendQuestion` before anything is counted, 403 `unconfirmed`). See "Accounts" below.
- `GET /me` tells the app what's allowed, in `access`: `trips`, `people` (0: can't host), `maps`, `ratings`, `sky`, `mustConfirm` and `fairUse`. That's only for showing it. Hiding a button protects nothing: the server must refuse too.

To try them, put `SKYHOP_PLANS=on` in `.env.local` and restart. You're then on Free. To give a local account a plan, stop the dev server and run
this with the email you signed up with:

```bash
node -e '
const { PGlite } = await import("@electric-sql/pglite")
const db = new PGlite(".data/postgres")
const [plan, email] = process.argv.slice(1)
const { rows } = await db.query(`insert into subscription (user_id, plan) select id, $1 from "user" where email = $2
  on conflict (user_id) do update set plan = excluded.plan, ends_at = null returning plan`, [plan, email])
console.log(rows.length ? `Now on ${plan}` : "No account with that email")
await db.close()
' --input-type=module premium you@example.com
```

### The rest of the planner

Shorter, as each file says at its top what it does and why. [docs/guide.md](docs/guide.md) has what people see.

**Accounts**

- Better Auth (`server/auth.ts`) does email and password, Google and Apple, and its own limits in the `rate_limit` table. `requireUser` and `sameOrigin` are in `server/session.ts`. `src/lib/auth-client.ts` is the browser's side, with the login pages in `src/login/`.
- Password reset emails go through Resend (`server/email.ts`), at most 5 a day to one inbox. Without its key there's no reset.
- **Signing up sends a link to confirm the address**, through Resend too. Nothing waits for it but Sky, and only for people who don't pay. Never asked: Plus and Premium, accounts with Google or Apple, accounts from before migration 0012 (`user.must_confirm` is false for them), and everyone where `RESEND_API_KEY` and `EMAIL_FROM` aren't both set.
  - The link is `/login?confirm=…`, works for 24 hours and logs nobody in. `src/login/confirm-panel.tsx` says how it went. The planner notices on focus and through the `skyhop:confirmed` storage key.
  - `POST /me/confirmation` sends it again: 5 a day for each person and each inbox, signing up included, and 200 a day for everyone (`server/confirm.ts`). Better Auth's own `/send-verification-email` is off, as it lets anyone send mail to any address.
  - Don't mark old accounts as verified to spare them: `email_verified` is also what lets Google or Apple join an account.
- `GET /me` gives the person, their settings and `access`. A picture they upload is kept in the database, and others get it at an address that can't be guessed (`server/routes/avatars.ts`, `toPerson`).
- The Mac app signs in with Google or Apple through the browser, which hands it a one-time code (`server/mac.ts`).
- How it looks (theme, text size, less motion) is kept in the browser (`src/lib/look.ts`). The profile is a second page over the planner, at `#profile` (`src/lib/page.ts`).

**The map and search**

- Leaflet with MapLibre shows OpenStreetMap; with `VITE_GOOGLE_MAPS_API_KEY` it's Google Maps for those whose plan has it (`src/components/travel-map.tsx`, `google-travel-map.tsx`, picked in `src/App.tsx` by `usesGoogle()`). Pins are drawn in `src/lib/pins.ts`.
- Search is Google's with that key and plan (`src/lib/google-search.ts`), or else OpenStreetMap's through Geoapify (`src/lib/geoapify.ts`, `VITE_GEOAPIFY_API_KEY`), which a hosted site needs. Everyone on Free searches this way, and its credits are shared by the whole site.
- A place's photo, hours and rating are looked up in the browser (`src/lib/place-info.ts`, `google-photos.ts`, `ratings.ts`), Google's only on Plus and Premium. A pin only shows once its photo is there (`src/lib/spot-ready.ts`).

**Days and routes**

- *Find Best Route* puts a day's stops in the best order, with meals at sensible times (`src/lib/route.ts`, `best-route.ts`). Walking and cycling times are from OSRM and public transport from Transitous: free community services, so requests go one at a time and answers are kept.
- Which meal a food place suits is worked out from its name, notes, hours and country (`src/lib/meals.ts`, `meal-guess.ts`), and what to order there from notes and reviews (`src/lib/dishes.ts`). Dish photos are examples from Wikimedia Commons, with their credit (`src/lib/dish-photos.ts`).
- Fares in Japan come from NAVITIME through `GET /fares` (`server/fares.ts`, `src/lib/fares.ts`). Its terms forbid keeping them: never cache or save one. 20 a day for each person.

**Stays**

- The app suggests areas to stay in from where the places are and when they're planned (`src/lib/stay.ts`, `stay-bases.ts`).
- Hotels with prices for the trip's dates come from trivago through `GET /stays` (`server/stays.ts`, `server/hotels.ts`), ordered by how good a deal they are (`shared/hotel-value.ts`, the same for Sky).
- A hotel's own preview photo is fetched by the server (`server/site-photo.ts`), and a restaurant's from Yelp (`server/yelp.ts`), which allows keeping it for 24 hours at most, so it isn't kept.
- These four are in `server/routes/lookups.ts`, only for people who are logged in, as they cost quota.

**Other**

- Someone who picks a destination on the landing page finds a small trip there once they're logged in (`src/lib/starter.ts`, `starter-trips.ts`).
- Shortcuts are in `src/lib/hotkeys.ts`. A place that's removed goes up in a puff (`src/lib/poof.ts`).
- Translations: `src/lib/i18n.ts`, with `zh.ts` and `es.ts`.
- The database is reached through `server/db/client.ts`: `pg` when hosted, PGlite in development and tests. `server/db/connection.ts` reads the address, and `migrate.ts` updates the tables.
- Tables that aren't named elsewhere: `sky_search` keeps Monid's searches for a week, and `usage` every count and limit.
- Every setting there is, with what it's for, is in `.env.example`.

## Rules that aren't obvious from the code

**Security**

- Check everything on the server. Someone can send any request without using our pages.
- Someone else's trip answers 404, exactly like one that doesn't exist, so nothing gives away that it's there.
- Every new endpoint needs `requireUser` (and `sameOrigin` if it changes something), a zod schema for its body, and a line in `tests/contract.test.ts`.
- What everyone shares, like a paid quota, needs two limits: `dailyLimit` for each person and `sharedLimit` for all together, as accounts are easy to make.
- Scripts only run from the places in `script-src` in `vercel.json`. A new inline script in an HTML file needs its hash there; `tests/contract.test.ts` says which. `npm run build && npx vite preview` uses the same policy.
- Count limits in the database, with `countOne` in `server/usage.ts`. Vercel runs many copies of the server, so a count in memory doesn't hold.
- Never log or send back keys, tokens, emails, or what another company's API answered.

**Metrics**

- [PostHog](https://posthog.com) counts what people do: `src/lib/metrics.ts` in the browser, `server/metrics.ts` on the server. Without `SKYHOP_POSTHOG_KEY` nothing is counted.
- Never send what someone typed, a place, a name, an email address or their real ID. `privacy.html` promises that, and lists what is sent: keep the two the same.
- In the planner, recordings hide all text, pictures, the map and the chat. A new part that shows something personal another way needs the class `ph-no-capture`.
- Our own events are sent with `count` ("signed up", "asked Sky", "hit a limit", "opened checkout"), `countPlan` in `server/plans.ts` ("plan started", …) and `countChange` in the browser ("place added", …). The landing page adds "saw pricing" and "picked a plan".
  The charts in PostHog go by these names, so renaming an event quietly empties them. Count anything about money or limits on the server, where ad blockers can't stop it.
- People in Europe are asked first. The server follows the same choice, from the `skyhop-metrics` cookie.
- Don't send PostHog's traffic through skyhop.now to get past ad blockers: Vercel would pass on the login cookies too.
- The PostHog project is in the EU and needs **cookieless mode** on. Otherwise it throws away the visits of people who said no.

**Database**

- After changing `server/db/schema.ts`, run `npm run db:generate` and commit what it writes. Never edit a migration that's already on `main`; add another.
- Every table needs `.enableRLS()`, with no policies. Supabase publishes tables without it. A test checks this.
- What belongs to a person must go when their account is deleted (`onDelete: "cascade"`). A test checks this for every table.
- The live site goes through a connection pooler: no named prepared statements, and no `SET` that should last between queries.
- Production builds run migrations before the new code is live, so the old code must still work with the new tables. Add first, remove in a later release.

**Text**

- Text people see goes through `t("…")`, or `msg("…")` where it's defined outside a component. The English sentence is the key.
- Each one needs a translation in both `src/lib/zh.ts` (Traditional Chinese, as used in Taiwan) and `src/lib/es.ts`. TypeScript fails without it.
- Labels (buttons, menu items, titles, fields) Start Every Word With A Capital. Sentences don't.
- Never put an undo button in a toast.
- Write short and plain. In titles use "-", not a long dash.
- If what we store, or who gets it, changes, update `privacy.html` and its date.

**Code**

- No semicolons, double quotes, two spaces. Follow the file you're in.
- Comments are short, in plain English, and say why, not what.
- Prefer a small function in `src/lib/` over a new dependency.
- Everything should work with a keyboard, on a phone, in dark mode, with "Reduce motion" on, and in all three languages. Spanish is often the longest.
- A phone's keyboard lies over the page on iOS. `src/lib/keyboard.ts` keeps its height in `--keyboard`: anything at the bottom that someone writes in must sit above it and have `data-rides-keyboard`, like Sky's box and the dialogs. Safari then leaves the page where it is. On phones, don't focus a text field unless they pressed it.
- A fix for a bug comes with a test that fails without it.

## Going live

**Pushing to `main` puts it live** on skyhop.now within a few minutes, and updates the live database if there's a new migration. So work on a
branch, open a pull request, and merge when the checks above pass. Vercel makes a preview for other branches; previews have no
database unless someone sets one up, so test signing in and saving on your computer.

A new setting has to be added in Vercel (**Settings**, **Environment Variables**) before the code that needs it goes live, and to `.env.example`.
Server settings should start with `SKYHOP_`, or be added to the list in `readEnv` in `server/dev.ts`, or development won't see them.

To work on the live site you need access to three things, which the project's owner can give: this GitHub organization, the Vercel project, and
the Supabase project. Payments are in Polar and the numbers in PostHog, if you need those too. None of them are needed to develop.

## Where it stands

Update this part when it changes.

- **Plans are on and on sale** since December 23, 2026. Buying, cancelling and deleting the account were tried in Polar's sandbox, not yet with a real card.
- **PostHog is live** since December 23, 2026. Its dashboard "SkyHop - Growth" has the path to paying, who comes back, where people come from and what Gemini costs.
- **The Mac app doesn't know about plans yet.** It still uses Google Maps for everyone, and from Sky it gets a 403 `unconfirmed` with no button to send the email again.
- **Every download button says "Coming Soon!"**, also the Mac's: its installer is in a private repo and Apple hasn't checked it yet. The old link and install steps are in the git history of `src/landing/download.tsx`.
- **Pushing changes at once is on `main`** since December 25, 2026, for Premium and for everyone who pays in a Premium host's trip. It only works once the two `SKYHOP_SUPABASE_…` settings are in Vercel, and it hasn't been seen working against the real Supabase project yet: try it with two browsers. The pricing page promises it since December 26, 2026 ("Instant updates"), invitations included, so it has to work. Next: private channels instead of public ones.
- **The new split of the plans is built on the branch `tiers`, not on `main` yet**, as of December 26, 2026: one saved trip on Free, free guests, 5 or 10 people by the host's plan, OpenStreetMap on Free, 3 days from Sky on Free, and a confirmed email address before Sky. Not tested against real Google, real Resend or the real Supabase project. Accounts from before it aren't asked to confirm.

## For AI agents

- Look at `git status` before you start and before you commit. Someone else may be working in the same folder: commit only your own files, by name, not with `git add -A`.
- Commit and push only when asked. A push to `main` is a release.
- Don't touch `.data/` or a dev server you didn't start. Use another `SKYHOP_DATA_DIR` and port.
- Check a visible change in a browser, not only with tests.
- Say plainly what you didn't test.
