# Going live

The site is <https://skyhop.now>. Vercel hosts the pages and the API; a [Supabase](https://supabase.com) Postgres database
holds the accounts and trips. Steps 1 to 3 are needed and take about 10 minutes. The rest can wait: a button whose keys aren't set says so.

Do steps 1 and 2 before the new code goes live, so its first build can set up the database.

## 1. Database

Use **one** of these. Either way, every production build then creates or updates the tables by itself.

### Through Vercel (least to copy)

1. Open [Supabase in the Vercel Marketplace](https://vercel.com/marketplace/supabase), press **Install**, and **Install** again.
2. Choose a region near the functions, which run in **Washington, D.C.** unless you changed it: **East US (North Virginia)**, `us-east-1`. Choose the **Free** plan, press **Continue**, name the database and press **Create**.
3. In the database's page, open **Projects**, press **Connect Project** and choose **skyhop**. Select **Production** only, since previews would otherwise write to the real data. Leave **Connection Name** empty.

This adds `POSTGRES_URL` (used by the site) and `POSTGRES_URL_NON_POOLING` (used to update the tables), plus others the app doesn't use.

### With a Supabase account you already have

1. In the [Supabase dashboard](https://supabase.com/dashboard), make a **New project** in **East US (North Virginia)**. Let it generate the database password, and keep a copy.
2. Press **Connect** at the top of the project and copy two addresses, putting the password in place of `[YOUR-PASSWORD]`.
3. In Vercel, open **skyhop**, then **Environment Variables**, and add both for **Production** only:

| Name | Value |
| --- | --- |
| `DATABASE_URL` | **Transaction pooler**: ends in `pooler.supabase.com:6543/postgres` |
| `DATABASE_URL_UNPOOLED` | **Session pooler**: the same with `5432` |

Don't use **Direct connection** (`db.….supabase.co`): on the free plan it only works over IPv6, which Vercel's builds don't have.
If the two ways are mixed, the `DATABASE_…` names win.

### Close Supabase's own API (recommended)

The app never uses Supabase's Data API. In Supabase, open **Integrations**, **Data API**, and turn **Enable Data API** off.
Even left on it shows nothing: every table has row level security with no policies, so only the server can read them.

### Push changes to Premium at once (optional)

People on Premium hear about others' changes to a shared trip, and about a new invitation, at once, instead of asking every few seconds. So does everyone on Plus in a trip whose host is on Premium. Their browsers
then listen to Supabase's Realtime directly. Only "this trip changed" goes through it, never anything of a trip, so no table
gets a policy and the Data API can stay off.

1. In Supabase, open **Realtime**, **Settings**, and leave **Allow public access** on. The channels' names can't be guessed, change every hour, and only the server gives them out.
2. In **Project Settings**, **API Keys**, copy the **Project URL** (`https://….supabase.co`) and the **Publishable key** (`sb_publishable_…`, or the older `anon` key). Never the secret one: browsers get this key.
3. In Vercel, add them for **Production** as `SKYHOP_SUPABASE_URL` and `SKYHOP_SUPABASE_KEY`, and redeploy.
4. Try it: open a shared trip in two browsers, the host on Premium. What one changes should show in the other in well under a second.
   If it takes a few seconds, look for `live:` in Vercel's logs. In Supabase's **SQL Editor**, `select realtime.send('{}'::jsonb, 'changed', 'test', false)` should run without an error.

Without the two settings nothing changes: everyone asks every 2.5 seconds. Supabase's free plan allows 200 browsers listening at once and 100 messages a second; more are refused, and those browsers go back to asking.

## 2. Two settings

In the project's **Environment Variables**, add these for **Production**:

| Name | Value |
| --- | --- |
| `BETTER_AUTH_SECRET` | What `openssl rand -base64 32` prints in the Terminal. Keep it private; changing it logs everyone out. |
| `BETTER_AUTH_URL` | `https://skyhop.now`, with no slash at the end. |

On the same page, make sure **Enable access to System Environment Variables** is ticked. Without it the build doesn't know it's for the real site, and doesn't make the tables.

## 3. Deploy

Push the code to `main`. If it's already there, open **Deployments**, then the newest one's **⋯** menu, and **Redeploy**.
New settings only apply to deployments made after them, so redeploy after each step below too.

The build log should say `The database is up to date.` If it says `No DATABASE_URL or POSTGRES_URL`, step 1 isn't connected to Production.
If it says `Not updating the database: VERCEL_ENV is ''`, tick the box in step 2 and redeploy.

## 4. Continue with Google (free)

1. In [Google Cloud Console](https://console.cloud.google.com), choose a project and open **Google Auth Platform**. Fill in the app's name and your email, and choose **External**.
2. Under **Audience**, press **Publish app**. The app only asks for a name, email and photo. Google may want to check the site before it shows your name and logo.
3. Under **Clients**, press **Create client** and choose **Web application**. Add this under **Authorized redirect URIs**, exactly:
   `https://skyhop.now/api/auth/callback/google`
4. Copy the secret now, because Google shows it once. Add both values to Vercel as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then redeploy.

Google can take from a few minutes to a few hours to accept a new address.

## 5. Continue with Apple (paid)

Needs the [Apple Developer Program](https://developer.apple.com/programs/), $99 a year. In **Certificates, Identifiers & Profiles**:

1. **Identifiers**: make an **App ID** with **Sign in with Apple** turned on.
2. **Identifiers**: make a **Services ID**. Turn on **Sign in with Apple**, press **Configure**, and pick that App ID. The domain is `skyhop.now`
   and the return URL is `https://skyhop.now/api/auth/callback/apple`.
3. **Keys**: make a key with **Sign in with Apple** for the same App ID. Download the `.p8` file; Apple lets you do it once.
4. Add these to Vercel, then redeploy:

| Name | Value |
| --- | --- |
| `APPLE_CLIENT_ID` | The Services ID |
| `APPLE_TEAM_ID` | Your team's ID, under **Membership details** |
| `APPLE_KEY_ID` | The key's ID |
| `APPLE_PRIVATE_KEY` | Everything in the `.p8` file, including its first and last lines |

Apple doesn't work on `localhost`.

## 6. Password reset and confirmation emails

Without this, someone who forgets their password can't get back in. It needs a domain you own: a `vercel.app` address can't send email.

1. In [Resend](https://resend.com), add your domain under **Domains** and make an API key.
2. Add `RESEND_API_KEY`, and `EMAIL_FROM` such as `SkyHop <hello@skyhop.now>`, to Vercel. Then redeploy.

The same two settings also turn on confirming an email address: whoever signs up gets a link, and Sky waits for it from people who don't pay.
Without them nobody is asked. Accounts from before this are never asked, nor are those with Google or Apple, or with Plus or Premium.

- At most 200 confirmation emails go out a day (`PER_DAY` in `server/confirm.ts`). Resend's free plan sends about 100 a day, resets included:
  lower the number or get a bigger plan, or a busy day leaves no room for reset emails.
- If these emails land in spam, new people can't use their free question for Sky. Check the domain's records in Resend.

## Check it

- [ ] <https://skyhop.now/api/health> shows `{"ok":true}`. An error means the database can't be reached or its tables weren't made
- [ ] <https://skyhop.now/api/config> shows `true` for each way of logging in you set up
- [ ] Sign up with an email, add a place, and rename the itinerary by clicking its name
- [ ] If you set up emails: the one to confirm the address arrives, and Sky answers once its link is opened
- [ ] Reload: it's all still there. Log in on your phone: it's there too
- [ ] Log out and back in, then try Google and Apple if you set them up
- [ ] Add a profile picture
- [ ] Stays still shows hotel prices

## Fares, restaurant photos and Sky (optional)

In Vercel, add these under **Environment Variables** for **Production**, then redeploy. [Setup and details](guide.md) says where they come from.

| Name | Without it |
| --- | --- |
| `NAVITIME_API_KEY` | **Compare fares** says fares aren't available |
| `YELP_API_KEY` | Restaurants use photos from other sources |
| `GEMINI_API_KEY` and `MONID_API_KEY` | Sky, the AI, says it can't answer yet |

## What the free database does

- **It pauses when nobody uses it.** After about a week with too little activity Supabase stops the database, and nobody can log in or load a trip.
  It emails a warning about a week before. A few people using the site each day is normally enough to prevent it.
- **To wake it**, open the project in the [Supabase dashboard](https://supabase.com/dashboard) and press **Resume project**. Everything is still there. You have one year; after that it can't be resumed.
- **It isn't backed up.** Supabase only makes daily backups on paid plans.
- **It holds 500 MB**, and the free plan allows two active projects. One account can use about 20 MB, so many made on purpose could still fill it.
  Look at the size now and then under **Reports**, **Database** in Supabase. Over the limit, Supabase may refuse requests, and nobody could save.

To slow down anyone trying, add a limit in Vercel (the free plan includes one): in the project's **Firewall**, press **Configure**, then **New Rule**.
If **Request Path** starts with `/api/itineraries`, then **Rate Limit**: 60 seconds, 300 requests, by IP. Save and publish it. The app waits and tries again by itself when it's told to slow down.

**Pro**, from $25 a month, never pauses and keeps daily backups for 7 days. It's worth it once people rely on the site.

### Backing it up yourself

Do this now and then, and before changing the tables. It needs `brew install libpq` once, and the certificate from Supabase under
**Database Settings**, **SSL Configuration**, **Download certificate**. Use the session pooler's address (port 5432) **without anything from the `?` on**:

```bash
export PGSSLMODE=verify-full PGSSLROOTCERT=~/Downloads/prod-ca-2021.crt
$(brew --prefix libpq)/bin/pg_dump "postgresql://…:5432/postgres" --schema=public --data-only --format=custom --file=skyhop.dump
```

The file has everyone's emails and trips in it, so keep it private and out of the project's folder.

To put it into a new, empty database, first deploy with that database connected, so the build makes the tables. Then, before anyone signs up:

```bash
$(brew --prefix libpq)/bin/pg_restore --no-owner --single-transaction --dbname="postgresql://…:5432/postgres" skyhop.dump
```

## If something's wrong

- **"Accounts aren't available right now"**: a setting from step 1 or 2 is missing, or you haven't redeployed since adding it. The project's **Logs** say which.
- **`redirect_uri_mismatch` from Google**: the address in step 4 must match exactly.
- **Everything about accounts fails after a quiet week**: the database is probably paused. See above.
- **The build fails at "Couldn't update the database"**: the last working version stays live. The line says why:
  - `ENOTFOUND`, `ENETUNREACH` or a timeout: it's paused, or the address is the direct one. Use the session pooler's.
  - `password authentication failed`: reset it in Supabase under **Database Settings**, then update the addresses in Vercel.
  - `The database address can't be read`: the password has a character like `/`, `?`, `#` or `@`. Reset it to letters and numbers.
  - `self-signed certificate in certificate chain`: Supabase changed its certificate. Download the new one (as for backups) and add its whole text to Vercel as `DATABASE_CA`.

## Changing the tables later

Edit `server/db/schema.ts`, run `npm run db:generate -- --name what-changed`, and commit the new file in `server/db/migrations`.
Never edit a migration that has been deployed. The next production build applies it before the new code goes live, so the old code must
still work with the new tables: add first, and remove in a later deployment.

## Plans: Free, Plus and Premium

What each plan allows is in `server/plans.ts`. **Leave this off until people can pay**: from the moment it's on, everyone without a plan is on Free,
which keeps one trip, can't invite anyone, and gets OpenStreetMap instead of Google Maps.
Trips they saved before stay: they can open and delete all of them, but only change the oldest.

Two things outside the code decide what Free costs and how well it works:

- **The Google Maps key is in the page for everyone**, also on Free, where only Sky uses it. In Google Cloud, restrict it to the site's address
  and to **Maps JavaScript API** and **Places API (New)**, and set a daily quota for each. The quota is what limits the bill: nothing on the server counts these lookups.
- **Search on Free is OpenStreetMap's.** Set `VITE_GEOAPIFY_API_KEY` ([guide](guide.md)), as the services without a key turn hosted sites away. Its free plan's credits are shared by everyone.

1. Give yourself and anyone else who should keep saving a plan. In Supabase, open the **SQL Editor** and run this with the account's address:

   ```sql
   insert into subscription (user_id, plan)
   select id, 'premium' from "user" where email = 'you@example.com'
   on conflict (user_id) do update set plan = excluded.plan, ends_at = null, updated_at = now();
   ```

   For a plan that ends, also set `ends_at`. To take one away: `delete from subscription where user_id = (select id from "user" where email = '...');`
   First check that the address is really theirs: accounts from before email confirmation never proved it, and newer ones only once `email_verified` is true.
2. Set up payments, below.
3. In Vercel, set `SKYHOP_PLANS` to `on` for **Production**, and redeploy. To turn it off again, set it to `off` and redeploy.

### Payments with Polar

[Polar](https://polar.sh) takes the payments. Its test version, the [sandbox](https://sandbox.polar.sh), is a separate account with separate keys and takes test cards.

1. Make four subscription products in US dollars. Their **external ID** is how SkyHop finds them, so it must be exactly this. Polar's API or command line tool can set it:

   | External ID | Every | Price |
   | --- | --- | --- |
   | `plus-month` | month | 24.99 |
   | `plus-year` | year | 249.90 |
   | `premium-month` | month | 39.99 |
   | `premium-year` | year | 399.90 |

   The site shows these amounts from `shared/prices.ts`. Polar is what people are charged: keep the two the same.
2. Make an access token with `checkouts:write`, `customer_sessions:write`, `customers:write` and `orders:read`. That's `POLAR_ACCESS_TOKEN`. `orders:read` is needed for the Trip Pass.
3. Add a webhook to `https://your-site/api/payments/webhook`, format **Raw**, with the events `customer.state_changed`, `subscription.updated`, `order.paid`, `order.refunded` and `order.updated`. Its secret is `POLAR_WEBHOOK_SECRET`.
4. In Vercel, add both for **Production** and redeploy. Leave `POLAR_ENVIRONMENT` empty: with `sandbox`, the live site refuses to sell, as test cards would give everyone a plan.
5. Optional: a one-time Trip Pass, $29, Plus for 30 days. Create that product in Polar (not a subscription). Put its product id in Vercel as `POLAR_TRIP_PASS_PRODUCT` and redeploy. Until that setting is there, the pass is hidden on the pricing page, refused at checkout, and not granted. A second pass adds 30 days from the later of the purchase and when the current one ends. A refund rebuilds the end from the orders that remain.

To try it on your own computer, put a sandbox token and `POLAR_ENVIRONMENT=sandbox` in `.env.local`, with the secret from `polar webhook listen --print-secret`. While the dev server runs, keep this open too:

```bash
polar webhook listen http://localhost:5173/api/payments/webhook
```

Pay with card `4242 4242 4242 4242`, any later date and any CVC. Polar refuses made-up addresses like `@example.com`, so type a real one on its page.
