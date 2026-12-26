# API

All under `/api`, JSON in and out, signed in with an http-only session cookie. Bodies and types: [`shared/api.ts`](../shared/api.ts).
Tables: [`server/db/schema.ts`](../server/db/schema.ts).

- Someone else's itinerary answers 404, exactly like one that doesn't exist, unless they joined it. Being invited opens nothing yet.
- Errors: `{ "error": { "code", "message" } }` with 400 `bad_request`, 401 `unauthorized`, 402 `plan_required`, 403 `forbidden` or `unconfirmed`, 404 `not_found`,
  409 `conflict`, 413 `too_large`, 422 `limit_reached`, 503 `unavailable`, 500 `internal`.
- The browser makes the ids, so every request can safely be sent again: creating something that already exists with the same id
  answers 200 with what's there and changes nothing, `PUT`s give the same result twice, and deleting something already gone
  succeeds and changes nothing.
- One itinerary holds up to 4 MB as JSON, and one account about 20 MB in the database (`LIMITS`). A change that goes over answers 422
  `limit_reached` and saves nothing; deleting always works.
- Signing up with an address that already has an account says so. Hiding that would mean confirming every address by email before the first login.
- Plans (`server/plans.ts`) are checked on the server for every request. Limits are counted in the database, in one step, so asking many times at once doesn't get past them. Until `SKYHOP_PLANS` is on, everyone can save and host up to 5 people.
  - Whether an itinerary can be changed goes by its host's plan, never a guest's. Free keeps one: the host's choice (`PUT /me/kept-trips`), or with none chosen a shared one first and then the oldest. For 14 days after a paid plan ends, every trip they already have stays editable. A change to another answers 402 `plan_required`, for the host and for guests. Reading, deleting a whole one, leaving, declining, stopping sharing and a `PATCH` with only `display` always work. Export is only in the browser, and always allowed.
  - One more itinerary of their own than the plan keeps (1 on Free, 100 otherwise): 422 `limit_reached`. Those they joined don't count towards Free's one.
  - Inviting, making a code and `POST /invitations/find` need Plus or Premium: 402 `plan_required`. Joining is for every plan.
  - Joining a full itinerary, or one whose host's plan doesn't host: 422 `limit_reached`. Up to 5 people on a Plus host's, 10 on a Premium host's, the host and those invited included.
- `access`, in `Me` and from `POST /payments/check`, is only for showing: `trips` (how many of their own they can have and change), `people` (in an itinerary they host; 0 means they can only join), `maps` (`google` or `open`), `ratings` (Google's ratings, photos and reviews), `sky`, `mustConfirm` (Sky waits for their email address) and `graceUntil` (until then, trips they already have stay editable after a paid plan ended). There's no `saves` any more.
- Every change inside an itinerary also moves its `updatedAt` forward.
- Confirming an email address is Better Auth's: `GET /api/auth/verify-email?token=` answers 200, or 401 with `TOKEN_EXPIRED` or `INVALID_TOKEN`. `POST /api/auth/send-verification-email` is off and answers 404; `POST /me/confirmation` is ours. `user.must_confirm` is false for accounts from before this, which are never asked.

| Method and path | Body | Answer | |
| --- | --- | --- | --- |
| `GET /health` | | `{ ok }` | Database reachable, and its tables made |
| `GET /config` | | `Config` | Which sign-ins are set up, and whether visits are counted |
| `* /auth/*` | | | [Better Auth](https://better-auth.com): sign up, sign in, sign out, Google, Apple, password reset, delete account |
| `GET /auth/mac/start`, `GET /auth/mac/finish`, `POST /auth/mac/exchange` | | | Google and Apple for the [Mac app](https://github.com/skyhop-now/skyhop-mac), through the browser: see `server/mac.ts` |
| `GET /me` | | `Me` | |
| `PATCH /me` | `UpdateMe` | `Me` | |
| `POST /me/confirmation` | | 204 | Sends the email to confirm their address again. 204 also when it's confirmed or not asked for. 422 `limit_reached` after 5 a day for one person or inbox, or 200 a day for everyone. 503 `unavailable` when it couldn't be sent |
| `PATCH /me/settings` | `UpdateSettings` | `Settings` | Only what's sent changes. `language` is `en`, `zh` or `es`, null until chosen. 404 if `currentItineraryId` isn't theirs |
| `PUT /me/kept-trips` | `KeptTrips` | `{ ids }` | Which of their own itineraries stay editable when Free keeps fewer. Empty: shared ones first, then the oldest. 404 if an id isn't theirs. 400 if that's more than the plan keeps |
| `PUT /me/avatar` | the image itself | `{ image }` | WebP, PNG or JPEG up to 512 KB, checked by content |
| `GET /me/avatar` | | the image | `ETag`, private cache |
| `GET /avatars/:version` | | the image | Someone else's uploaded picture. The address can't be guessed, and comes with the people in a trip, an invitation or a search by email |
| `DELETE /me/avatar` | | 204 | |
| `GET /fares?start&goal&start_time` | | `{ items }` | Train routes in Japan from NAVITIME, never stored. 20 a day per person. 503 without `NAVITIME_API_KEY` |
| `POST /payments/checkout` | `StartCheckout` | `PageLink` | Polar's page to pay for a plan, or to change the one they pay for already. 503 until plans can be bought: `payments` in `GET /config` says so |
| `POST /payments/portal` | - | `PageLink` | Polar's page to change plan or card, or cancel |
| `POST /payments/check` | - | `Access` | Asks Polar what they pay for now, for someone who just came back from it |
| `POST /payments/webhook` | Polar's own | 202 | Only for Polar: the signature is checked, and who it's about is all that's used. No login |
| `POST /chat` | `AskSky` | `SkyEvent`s, one JSON object per line | A question for Sky, the AI. Free: one, ever, and a whole trip of at most 3 days (`TRIP_DAYS_FREE`; `trip.wanted` then says how many were asked for). 403 `unconfirmed`, before anything is counted, for someone who doesn't pay and hasn't confirmed their email address, where emails can be sent. Plus: 100 a month. Premium: no limit. Everyone: at most 60 an hour and 200 a day. Only so much of a long trip, conversation or file is read, and PDFs up to about 100 pages. Before the plans start, 30 a day. It isn't counted if Sky fails before answering. Nothing is saved here: `edit`, `stop` and `hotels` say what to change, and the browser does it with the requests below. Sky can only change what was sent with its `id`, and a page that sends no ids, `categories` or `stay` never gets `edit` or `hotels`. One question may plan up to 4 rounds and look up hotels twice, and still counts once. A page that also sends `screen` can get a `use`: tools for the app itself (`SkyTool`), like the best route for a day or where to stay. With `next`, it sends the same question again with `went`: that token, `done` and the results. Such a leg isn't counted, and its token works once, for 5 minutes, for that person and question. At most 5 legs and 7 rounds in all, and 4 hotel searches in each leg. Without `GEMINI_API_KEY` and `MONID_API_KEY`, always the same sample, or 503 on Vercel |
| `GET /site-photo?url` | | `{ image, description }` | What a hotel's own website shows in link previews. Only public addresses are visited. 1,000 a day per person, together with Yelp photos |
| `GET /stays?lat&lng&in&out&…` | | `{ stays }` | Hotels with live prices from trivago, for Stays. At most 500 a day for each person and 10,000 for everyone |
| `GET /yelp-photo?name&lat&lng` | | `{ enabled, photo }` | `enabled` is false without `YELP_API_KEY`. Shares the limit above |
| `GET /itineraries` | | `ItineraryList` | Their own and those they joined, oldest first. `role` is only there when others are in it or invited, and `readOnly: true` when the host's plan doesn't keep it. `keptTripIds` is the host's choice |
| `GET /invitations` | | `InvitationList` | Itineraries they're invited to and haven't joined, with the host first in `people` |
| `GET /invitations/live` | | `LiveTicket` | On Premium: where the browser hears at once that their invitations changed, like `GET /itineraries/:id/live`. `live` is null for everyone else, and where that isn't set up |
| `POST /invitations/find` | `FindPerson` | `FoundPerson` | Whose account has exactly this user ID (`publicId`, from `GET /me`) or email address: only a name and picture, or null. 100 a day per person |
| `POST /invitations` | `SendInvitation` | 204 | Only the host can, on Plus or Premium. 404 if nobody has that user ID or address. At most 5 people in one itinerary on Plus and 10 on Premium, those invited and the host included. 50 a day per person |
| `POST /invitations/:id/accept` | | 204 | `:id` is the itinerary's. On every plan. From then on they can read and change it like the host, but not invite. Moves the itinerary's version, so the others see them |
| `DELETE /invitations/:id` | | 204 | Declines it, on every plan. One they already joined stays |
| `POST /invitations/code` | `MakeCode` | `JoinCode` | Only the host can, on Plus or Premium. The same code until it ends, after 24 hours; then a new one. Whoever has it can join, while there's room |
| `POST /invitations/code/look` | `UseCode` | `Invitation` | What the code is for. 404 when it isn't right or has ended. 20 wrong ones a day per person and 100 per network, then 422 |
| `POST /invitations/code/join` | `UseCode` | 204 | Counts wrong codes together with the one above |
| `POST /itineraries` | `CreateItinerary` | 201 `FullItinerary` | Empty, or with a whole trip; `open` makes it the current one |
| `GET /itineraries/:id` | | `FullItinerary` | |
| `PATCH /itineraries/:id` | `UpdateItinerary` | `ItinerarySummary` | Name, how it was left (merged), and the budget for everyone together. `null` clears the budget. With only `display` it also works on one that's `readOnly` |
| `PUT /itineraries/:id/trip` | `Trip` | `FullItinerary` | Replaces everything inside (import), also the budget: without one there, it has none |
| `DELETE /itineraries/:id` | | `{ currentId }` | A guest only leaves it; the host deletes it for everyone. If it was open, its neighbour opens. Deleting the last one is allowed: `currentId` is then null and the browser makes a fresh unnamed one. One that is missing or someone else's gives the same 200 with the unchanged `currentId`, and nothing happens |
| `GET /itineraries/:id/version` | | `ItineraryVersion` | When it last changed, and `readOnly: true` when the host's plan doesn't keep it. The app asks every 2.5 seconds while a shared one is in view, or while a plan ending can turn it read-only, and loads the itinerary when either moved |
| `GET /itineraries/:id/live` | | `LiveTicket` | On Premium, or on any plan in a Premium host's trip: where the browser hears at once that it changed, on Supabase's Realtime, and until when. It then asks for the version only every 30 seconds. `live` is null for everyone else, and where that isn't set up |
| `DELETE /itineraries/:id/people` | | 204 | Only the host can, on every plan. Everyone else is out, and invitations and the code are gone. The trip stays |
| `POST /itineraries/:id/here` | | `MemberList` | They have it open now. Answers with everyone in it, the host first (who also gets those invited, with `isInvited`), and who is active: heard from in the last 35 seconds |
| `POST /itineraries/:id/categories` | `Category` | 201 `Category` | |
| `PUT /itineraries/:id/categories` | `ReorderCategories` | `{ categoryIds }` | Any that aren't listed stay, at the end. Any that are gone are skipped |
| `PATCH /itineraries/:id/categories/:categoryId` | `UpdateCategory` | `Category` | |
| `DELETE /itineraries/:id/categories/:categoryId` | | 204 | Also deletes its places |
| `PUT /itineraries/:id/categories/:categoryId/places` | `ReorderPlaces` | `{ placeIds }` | Any that aren't listed stay, at the end. Any that aren't in it are skipped |
| `POST /itineraries/:id/places` | `CreatePlace` | 201 `Place` | `dayIds` that no longer exist are skipped. `cost` is for everyone, for the whole visit or stay; `estimate` says nobody looked it up |
| `PATCH /itineraries/:id/places/:placeId` | `UpdatePlace` | `Place` | `null` clears a field |
| `DELETE /itineraries/:id/places/:placeId` | | 204 | Also off every day. With `?instead=<id>`, only if that place is there, and otherwise 404: the one that takes over may not have been saved |
| `POST /itineraries/:id/days` | `CreateDay` | 201 `Day` | |
| `PUT /itineraries/:id/days` | `ReorderDays` | `{ dayIds }` | The same as for categories |
| `PATCH /itineraries/:id/days/:dayId` | `UpdateDay` | `Day` | |
| `DELETE /itineraries/:id/days/:dayId` | | 204 | Its places stay |
| `PUT /itineraries/:id/days/:dayId/stops/:placeId` | | `Day` | Adds to the end; already there changes nothing |
| `DELETE /itineraries/:id/days/:dayId/stops/:placeId` | | 204 | |
| `PUT /itineraries/:id/days/:dayId/stops` | `ReorderStops` | `Day` | The stops in this order. Any on the day that aren't listed stay, at the end: they were added somewhere else meanwhile. Take one off with `DELETE` |
| `PUT /itineraries/:id/days/:dayId/route` | `ApplyRoute` | `Day` | The same, plus how to travel between them |

## Hosting decision: Supabase

The hosted database is Supabase Postgres. It is used only as a Postgres database, reached from the server;
Better Auth keeps the accounts, and the browser never talks to Supabase.

- **Row level security must be on for every table, with no policies.** Supabase publishes the `public` schema through its Data API,
  so without it anyone holding the project's public key could read accounts and trips. The server connects as the tables' owner, which it doesn't affect.
- The app connects through the transaction pooler (port 6543): no named prepared statements, no session state between queries.
  Migrations need a session (advisory lock): the session pooler or direct connection (port 5432). The direct one may be IPv6 only.
- Accept both our names and those Supabase's Vercel integration adds: `DATABASE_URL` or `POSTGRES_URL` for the app,
  `DATABASE_URL_UNPOOLED` or `POSTGRES_URL_NON_POOLING` for migrations. Ours win as a pair, so both are always the same database.
  Development only reads `DATABASE_URL`, so a pulled `.env.local` never points it at the real data.
- Connections use TLS, with the certificate and host name always checked. Supabase has its own certificate authority, which is built in
  ([`server/db/connection.ts`](../server/db/connection.ts)); `sslmode` and the like in an address are ignored, except on this computer.
