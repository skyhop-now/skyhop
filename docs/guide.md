# Setup and details

Everything the planner does, and the optional keys that add to it. For a quick look, see the [README](../README.md).

Plan a trip on a map: search or paste a location, drop a pin, and file it under a category
(e.g. **Destinations**, **Accommodations**, **Restaurants**) so you can see where you're staying relative to where you're going.

```bash
npm install
npm run dev
```

The landing page is at `/` (`src/landing`). It leads to `/login` (`src/login`), and from there to the planner at `/app`.

`npm run dev` also runs the API and a database, with nothing to set up. Sign up with any email and password. Everything is kept in `.data`;
delete that folder to start over. Google, Apple and password reset emails need keys: [Going live](deploy.md) has the steps, and
`.env.example` lists the names.

- **Search / paste** — the box at the top of the map takes place names, addresses, `lat, lng` pairs, or Google Maps links (pasting searches immediately).
- **Click the map** — with a Google key, click any place on the map to see its card, with its rating on Google Maps, and save it. Clicking a pin again closes its card, and hovering over one of Sky's pins shows it.
- **Categories** — create, rename, recolour and delete; filter the map and list by category with the chips.
- **Drag and drop** — drag a place in the sidebar to put it in another spot or another category. On a phone or with the keyboard, its ⋯ menu moves it up, down or to a category.
- **Photos** — from Wikipedia and Wikimedia Commons, plus Google Maps photos (restaurants, shops) with a Google key.
- **Notes** — write anything about a place from its ⋯ menu.
- **Stays** — suggests the best areas to stay for your saved places and days, says why, and outlines each on the map (everywhere within a 12 minute walk of its station) with its
  hotels, hostels and guest houses (OpenStreetMap). Airbnb opens on the same area and dates, and Google Hotels compares prices.
  A trip across a whole region, like a week in Orange County, gets a few bases, each with its own nights in a row. Where most places have no trains nearby, it goes by car: areas are
  around your places instead of stations, and reach as far as a 6 minute drive.
- **What to order** — food places on the day cards show a dish to try with an example photo of it. The dish comes from your notes,
  then the one most mentioned in Google reviews (with a Google key), then the restaurant's name or OpenStreetMap cuisine.
- **Meals** — places in a food category can be marked breakfast, lunch, dinner, a night out or not sure. Any other place can be marked as a night out too.
- **Resizable sidebar** — drag its right edge; double-click to reset.
- **Collapsible days** — while no single day is chosen, click a day's title to hide or show its stops.
- **Best route** — a day's ⋯ menu orders its stops with breakfast first, lunch around midday, dinner after the sights and bars and clubs last, choosing the
  quickest of walking, cycling and public transport for each leg (OSRM and [Transitous](https://transitous.org), no key needed).
  Food places without a meal tag get a best guess from their name, notes, cuisine, opening hours and country.
- **Fares in Japan** — press **Compare fares** on a leg for the fastest, cheapest and best value trains (needs a free key, below).
- **Distances** — select a place to see straight-line distances to every other pin.
- **Import and export** — the ⋯ menu beside the trip's name saves the whole itinerary as a file. Importing it in another
  browser replaces what's there and shows the same trip: places, notes, days, routes, and the tab and sections you had open.
- **Plan together** — *Send Itinerary* in the same menu invites someone by their user ID, which is in their settings, or by the email address of their SkyHop account. They see a red number on their ⋯ menu, and *Accept Invitation* there puts the trip among theirs, for both to change; *Decline* removes it. Only the host needs Plus or Premium: guests join on any plan. Or press *Create Code* there and share it: whoever types it under *Join Itinerary* within 24 hours is in. Up to 5 people on Plus and 10 on Premium, by the host's plan. Their pictures are beside the trip's name, with a green dot on those who have it open now. What the others change shows by itself within a few seconds. *Stop Sharing* makes it only the host's again.
- **Several itineraries** — the same menu also starts a new itinerary, and renames or deletes the open one. The arrow beside its name switches between the ones you have. Deleting your only itinerary leaves you with an empty planner. Click its name at the top to rename it too. On Free only one of your own stays editable: a shared one first, then the oldest, or the one you pick in the sidebar. The others can still be read and exported. After a paid plan ends, every trip you already have stays editable for 14 days.
- **Language** — switch between English, Traditional Chinese and Spanish at the top right of the map; your account remembers it. Place names you've saved stay as they are.
- **Accounts** — your name at the bottom of the sidebar opens your profile and logs you out.
- Data is saved to your account in the database, so it's the same on every device. Each change is sent on its own through the [API](api.md),
  and waits in your browser until it can be sent.

## Hotel prices

Press + on a hotel to add it to Accommodations and to the end of each day you'd sleep there.

Stays shows hotels with live prices for your dates, from trivago's public search service (no key). Filter by price, guest
rating, stars, free cancellation, breakfast and more; prices follow your days' dates unless you pick others. `server/stays.ts` asks trivago (with `server/hotels.ts`, which Sky uses too):
Vercel runs it as a function, and `npm run dev` serves it on your computer. Another static host needs the same small function;
without it, or where trivago lists nothing, Stays shows hotels from the map data without prices.

## Search and Stays on a hosted site

Without any key these use Photon, which works on your own computer but refuses some hosted sites, including every
`vercel.app` address. A free [Geoapify](https://myprojects.geoapify.com) key fixes both:

1. Create a project there and copy its API key.
2. Add it as `VITE_GEOAPIFY_API_KEY` in your host's environment variables (and in `.env.local` for your computer), then deploy again.
3. The key is visible to visitors, so limit it to your site's address in Geoapify's key settings.

The free plan covers 3,000 credits a day: a search request costs 1, and hotels or stations about 1 per 20 found.

## Accurate search with Google (recommended)

Without a Google key, search uses OpenStreetMap (Geoapify or Photon while typing, plus Nominatim on Enter), preferring places near
what the map shows. It still misses many businesses, English names and misspellings.
With a Google key, the app uses Google Places search and a Google map instead. Once the plans are on, only Plus and Premium get those, with Google's ratings, photos and reviews;
Free stays on OpenStreetMap, and uses Google only to find the places of Sky's one answer.

1. In [Google Cloud Console](https://console.cloud.google.com), create a project and add billing.
2. Enable **Maps JavaScript API** and **Places API (New)**.
3. Create an API key. Restrict it to your site's address (e.g. `http://localhost:5173/*`) and to those two APIs,
   and set a daily quota and a budget alert.
4. `cp .env.example .env.local`, paste the key in, and restart `npm run dev`.

Personal use should stay within Google's free monthly allowances.

## Fares in Japan (optional)

1. Sign up at [RapidAPI](https://rapidapi.com) and open
   [NAVITIME Route(totalnavi)](https://rapidapi.com/navitimejapan-navitimejapan/api/navitime-route-totalnavi).
2. Under **Pricing**, subscribe to **Basic**: free, 500 requests a month, and it stops at the limit.
3. Copy the `X-RapidAPI-Key` value from the **Endpoints** tab.
4. Add `NAVITIME_API_KEY=...` to `.env.local` and restart `npm run dev`.

Each comparison uses two requests. Local buses aren't covered, train times are averages, and line names are in Japanese.
NAVITIME's terms don't allow storing its data, so fares are never saved with your trip. The key stays on
the server (`server/fares.ts`). For the live site, add it in Vercel too: [Going live](deploy.md). Each person can compare 20 fares a day.

## Sky, the AI (optional)

Sky finds places that people recommend on TikTok, YouTube and Instagram, and pins them on the map. Each itinerary has its
own chats, kept in the browser until they're deleted or you log out. Ask for a place by name ("take me to Morrison Academy in Taichung") and it goes straight to the map, without searching
what people post. Tell it to add places ("add the second one to day 2") and they're saved. Ask it to plan ("plan 3 days in Osaka", up to 7 days, or 3 on Free) and it makes a category for the trip,
fills your days with sights, lunch and dinner, and works out the routes, while the sidebar shows them come in one by one. Ask for something more ("now add a nice restaurant") and it picks one that fits the plan, on the right day.

Sky also changes what's there, when you ask: remove, move or swap places, reorder or swap days, rename things, or clear it all ("drop the museum and make day 2 lighter"). A place is only replaced once
the new one is found on the map; otherwise the old one stays and the chat says so. **Undo**, in the chat, takes back everything the last answer changed, and leaves what you changed yourself.

Sky can use the tabs like you do. "Make day 6 less of a zigzag" is the **Best route** button. "Where should I stay?" is **Suggest Where To Stay**, for the whole trip, and then "with a pool, under $350" sets the filters
and "put the best one of each area in" saves them on their nights. "Open day 5" opens it, and "this day" or "the second hotel" is what's on your screen. It can do several after each other, and looks at what came of each.

Ask for a hotel somewhere that isn't in your trip and Sky looks up live prices on trivago for your dates, in up to four parts of a region. It shows a list, or puts the best one in if you say so. Prices may change, and booking is up to you.
Tell it what you want to spend ("keep it under $800 for the two of us") and it keeps that with the trip, estimates what places cost, and adds it all up. Only what's in the budget's currency is counted.

Places that usually need a reservation are flagged; the ⋯ menu marks them as reserved. **Past chats** opens an earlier one. Sky remembers the last 30 questions of a chat, and reads images, PDFs and text files.

1. Create a key in [Google AI Studio](https://aistudio.google.com), with billing on: Google may use what's sent with a free key to improve its products.
   Set a spending limit there too.
2. Create a key at [Monid](https://monid.ai) and add a little balance. Each question makes six searches, two on each site, and a third where those find too little. Nine cost about $0.005, so $1 lasts at least 190 questions.
   When it runs out, Sky uses Monid's free searches: slower, without Instagram, and at most 50 searches an hour and 200 a day for the whole site, which is about 8 to 12 questions an hour.
3. Add them as `GEMINI_API_KEY=...` and `MONID_API_KEY=...` to `.env.local` and restart `npm run dev`. Without them, Sky always answers with a sample.
4. Recommended: add a Google Maps key, as above. The free map data misses many small restaurants and bars, and Sky only pins what it can find.
   Google's [Place Details Enterprise](https://developers.google.com/maps/billing-and-pricing/pricing) covers this, as it comes with the rating: one for each spot, with 1,000 a month free.

Gemini gets the question, the files, what was asked before, and the trip: places, days, categories, the start of notes, bookings, costs and the budget. trivago gets the area, dates, guests, rooms, currency, language and country. Monid only gets the short searches Gemini writes. What those
found is kept in the database for a week, so the same search is quick for the next person. For events and other things that change quickly, only what was found in the last day is used. Each person can ask 30 questions a day, until the plans start (`server/plans.ts`). For the live
site, add the keys in Vercel too: [Going live](deploy.md).

## Restaurant photos from Yelp

With a Yelp Places API key, restaurants on the day cards show their Yelp photo.

1. Sign up at [Yelp's developer site](https://docs.developer.yelp.com/docs/places-intro) and create a key. Photos need a plan that
   includes them; there's a 30-day trial, then a monthly fee.
2. Put it in `.env.local` as `YELP_API_KEY=...` and restart `npm run dev`.

Without a key, or when Yelp has no listing with the same name nearby, the other photo sources are used. Yelp allows its
content to be kept for 24 hours at most, so photos are never saved with your trip. The key stays on the server
(`server/yelp.ts`). For the live site, add it in Vercel too.

## Tests

```bash
npm test
```

They use a temporary database in memory. To also run the ones about overlapping requests, point `TEST_DATABASE_URL` at a Postgres
server on your computer. The tests make their own databases and two roles there, and leave them behind:

```bash
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test
```

Stack: Vite, React, TypeScript, Tailwind v4, shadcn/ui (sidebar), Leaflet + MapLibre with the
[OpenFreeMap](https://openfreemap.org) dark style, and OpenStreetMap (Geoapify or Photon, and Nominatim) for geocoding. No API keys needed on your own computer.
The API is Hono with Better Auth and Drizzle on Postgres (`server/`, `shared/api.ts`).
