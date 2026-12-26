import { sql } from "drizzle-orm"
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core"
import type { Budget, Cost, Display, StayFilters, TravelLeg } from "../../shared/api.js"
import type { Post } from "../monid.js"

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (value) => Buffer.from(value),
})
const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const createdAt = () => at("created_at").notNull().defaultNow()
const updatedAt = () => at("updated_at").notNull().defaultNow().$onUpdate(() => new Date())

// Supabase puts every table here on the web through its Data API. Row level security with no policies closes them to
// everyone but their owner, which is who the server connects as. tests/contract.test.ts checks that none is missed.

// ---- Accounts: the tables Better Auth reads and writes ----

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Better Auth lowercases it before every read and write. */
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  /** Sky waits until their address is confirmed. Not for accounts from before that was asked, which a migration set to false. */
  mustConfirm: boolean("must_confirm").notNull().default(true),
  /** A Google photo's address, or /api/me/avatar once they upload their own. */
  image: text("image"),
  /** What they give others to be invited by, as an email address may be hidden (Apple). Random, and says nothing about them. */
  publicId: text("public_id").notNull().unique().default(sql`upper(left(gen_random_uuid()::text, 8))`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}).enableRLS()

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: at("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("session_user_idx").on(t.userId), index("session_expires_idx").on(t.expiresAt)],
).enableRLS()

/** One way of signing in: a password (hashed), Google or Apple. Someone can have several. */
export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: at("access_token_expires_at"),
    refreshTokenExpiresAt: at("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("account_user_idx").on(t.userId), uniqueIndex("account_provider_key").on(t.providerId, t.accountId)],
).enableRLS()

/** Short-lived tokens: password resets, email checks, sign-ins in progress. */
export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: at("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
).enableRLS()

/** Counts sign-in attempts. In the database because each serverless instance has its own memory. */
export const rateLimit = pgTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
}).enableRLS()

// ---- Profile ----

/** An uploaded profile picture, already shrunk by the browser. */
export const avatar = pgTable(
  "avatar",
  {
    userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
    contentType: text("content_type").notNull(),
    data: bytea("data").notNull(),
    hash: text("hash").notNull(),
    updatedAt: updatedAt(),
  },
  // For its address, which others see it at.
  (t) => [index("avatar_version_idx").on(sql`left(${t.hash}, 16)`)],
).enableRLS()

/** Preferences that follow someone between devices. */
export const userSettings = pgTable(
  "user_settings",
  {
    userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
    /** Which itinerary opens. */
    currentItineraryId: text("current_itinerary_id").references(() => itinerary.id, { onDelete: "set null" }),
    sidebarWidth: integer("sidebar_width"),
    routeBikes: boolean("route_bikes").notNull().default(true),
    stayFilters: jsonb("stay_filters").$type<StayFilters>(),
    /** Null until they choose one. */
    language: text("language", { enum: ["en", "zh", "es"] }),
    updatedAt: updatedAt(),
  },
  // For clearing current_itinerary_id when an itinerary is deleted.
  (t) => [index("user_settings_current_itinerary_idx").on(t.currentItineraryId), check("user_settings_language_check", sql`${t.language} in ('en', 'zh', 'es')`)],
).enableRLS()

// ---- Plans ----

/**
 * Who has Plus or Premium. Without a row someone is on Free. It's apart from `user`, which signing up and Better Auth
 * write to, so no request can give anyone a plan: only the server itself does. See server/plans.ts.
 */
export const subscription = pgTable(
  "subscription",
  {
    userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
    plan: text("plan", { enum: ["plus", "premium"] }).notNull(),
    /** Paid until then. Null: no end. */
    endsAt: at("ends_at"),
    /** When Polar charges them again. */
    renewsAt: at("renews_at"),
    /** The subscription at Polar. Null for a plan we gave someone, which Polar has no say over. */
    polarId: text("polar_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("subscription_plan_check", sql`${t.plan} in ('plus', 'premium')`)],
).enableRLS()

/**
 * Plus for 30 days, from a one-time Polar order. One row for each person: a second pass moves `expires_at` forward.
 * Read at request time, so it ends without a job. Only the Polar webhook writes here.
 */
export const tripPass = pgTable(
  "trip_pass",
  {
    userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
    /** When Plus from the pass ends. */
    expiresAt: at("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
).enableRLS()

/**
 * Each Polar order that bought a Trip Pass. The order id is the key, so a message that comes twice never extends the pass twice.
 * A refund marks the row and never deletes it, so a replayed payment can't grant it again.
 */
export const tripPassOrder = pgTable(
  "trip_pass_order",
  {
    polarOrderId: text("polar_order_id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    purchasedAt: at("purchased_at").notNull(),
    /** Set when Polar refunded it. The pass then loses those 30 days. */
    refundedAt: at("refunded_at"),
    createdAt: createdAt(),
  },
  (t) => [index("trip_pass_order_user_idx").on(t.userId)],
).enableRLS()

/** How often something was used in a period, for limits. In the database because each serverless instance has its own memory. */
export const usage = pgTable(
  "usage",
  {
    /** What, and by whom. Addresses are scrambled. */
    key: text("key").notNull(),
    /** A day, a month, an hour or "once". */
    period: text("period").notNull(),
    count: integer("count").notNull(),
    /** Null for what outlives the account: that an address had its free try. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    at: at("at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.key, t.period] }), index("usage_user_idx").on(t.userId), index("usage_at_idx").on(t.at), check("usage_count_check", sql`${t.count} >= 0`)],
).enableRLS()

// ---- Trips ----
// Ids inside an itinerary are only unique there ("stays", "eat" and "destinations" are in every one, and an
// exported file can be imported twice), so its tables are keyed by (itinerary_id, id).

export const itinerary = pgTable(
  "itinerary",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** Null until it's named. */
    name: text("name"),
    /** The tab, filters and folded sections it was left on. */
    display: jsonb("display").$type<Display>().notNull(),
    /** For everyone together. Null until Sky is told one. */
    budget: jsonb("budget").$type<Budget>(),
    createdAt: createdAt(),
    /** Also moved forward by changes to anything inside it. */
    updatedAt: updatedAt(),
  },
  (t) => [index("itinerary_user_idx").on(t.userId, t.createdAt)],
).enableRLS()

/**
 * Who else plans an itinerary: invited, and joined once they accept. Its host is `itinerary.user_id`, who isn't in here.
 */
export const member = pgTable(
  "member",
  {
    itineraryId: text("itinerary_id").notNull().references(() => itinerary.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** Null while they're only invited, which gives no access. */
    joinedAt: at("joined_at"),
    /** How they left it. The host's is in `itinerary`. */
    display: jsonb("display").$type<Display>(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.itineraryId, t.userId] }), index("member_user_idx").on(t.userId)],
).enableRLS()

/** The code that lets anyone who has it join an itinerary, until it ends. At most one for each. */
export const joinCode = pgTable(
  "join_code",
  {
    itineraryId: text("itinerary_id").primaryKey().references(() => itinerary.id, { onDelete: "cascade" }),
    /** Readable, so the host can look at it again. */
    code: text("code").notNull().unique(),
    endsAt: at("ends_at").notNull(),
  },
).enableRLS()

/** When someone last had an itinerary open, also its host, to show who's active. */
export const presence = pgTable(
  "presence",
  {
    itineraryId: text("itinerary_id").notNull().references(() => itinerary.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    seenAt: at("seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itineraryId, t.userId] }), index("presence_user_idx").on(t.userId)],
).enableRLS()

const itineraryId = () => text("itinerary_id").notNull().references(() => itinerary.id, { onDelete: "cascade" })

export const category = pgTable(
  "category",
  {
    itineraryId: itineraryId(),
    id: text("id").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itineraryId, t.id] }), check("category_color_check", sql`${t.color} ~* '^#[0-9a-f]{6}$'`)],
).enableRLS()

export const place = pgTable(
  "place",
  {
    itineraryId: itineraryId(),
    id: text("id").notNull(),
    categoryId: text("category_id").notNull(),
    name: text("name").notNull(),
    address: text("address").notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    wikidata: text("wikidata"),
    googlePlaceId: text("google_place_id"),
    website: text("website"),
    meal: text("meal", { enum: ["breakfast", "lunch", "dinner", "night", "unsure"] }),
    /** Has to be booked ahead, or is. Null for neither. */
    booking: text("booking", { enum: ["needed", "done"] }),
    notes: text("notes"),
    /** For everyone, for the whole visit or stay. Null when it isn't known. */
    cost: jsonb("cost").$type<Cost>(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.itineraryId, t.id] }),
    // Deleting a category deletes its places.
    foreignKey({ name: "place_category_fk", columns: [t.itineraryId, t.categoryId], foreignColumns: [category.itineraryId, category.id] }).onDelete("cascade"),
    index("place_category_idx").on(t.itineraryId, t.categoryId),
    check("place_lat_check", sql`${t.lat} between -90 and 90`),
    check("place_lng_check", sql`${t.lng} between -180 and 180`),
    check("place_meal_check", sql`${t.meal} in ('breakfast', 'lunch', 'dinner', 'night', 'unsure')`),
    check("place_booking_check", sql`${t.booking} in ('needed', 'done')`),
  ],
).enableRLS()

export const day = pgTable(
  "day",
  {
    itineraryId: itineraryId(),
    id: text("id").notNull(),
    name: text("name").notNull(),
    date: date("date", { mode: "string" }),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itineraryId, t.id] })],
).enableRLS()

/** A place on a day, in visiting order. Positions only need to sort; they may have gaps. */
export const dayStop = pgTable(
  "day_stop",
  {
    itineraryId: text("itinerary_id").notNull(),
    dayId: text("day_id").notNull(),
    placeId: text("place_id").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.itineraryId, t.dayId, t.placeId] }),
    foreignKey({ name: "day_stop_day_fk", columns: [t.itineraryId, t.dayId], foreignColumns: [day.itineraryId, day.id] }).onDelete("cascade"),
    foreignKey({ name: "day_stop_place_fk", columns: [t.itineraryId, t.placeId], foreignColumns: [place.itineraryId, place.id] }).onDelete("cascade"),
    index("day_stop_place_idx").on(t.itineraryId, t.placeId),
  ],
).enableRLS()

/** How to get from one stop to another on a day, from Find best route. */
export const travelLeg = pgTable(
  "travel_leg",
  {
    itineraryId: text("itinerary_id").notNull(),
    dayId: text("day_id").notNull(),
    fromId: text("from_id").notNull(),
    toId: text("to_id").notNull(),
    position: integer("position").notNull(),
    minutes: doublePrecision("minutes").notNull(),
    steps: jsonb("steps").$type<TravelLeg["steps"]>().notNull(),
    noTransit: boolean("no_transit"),
    others: jsonb("others").$type<NonNullable<TravelLeg["others"]>>(),
  },
  (t) => [
    primaryKey({ columns: [t.itineraryId, t.dayId, t.fromId, t.toId] }),
    foreignKey({ name: "travel_leg_day_fk", columns: [t.itineraryId, t.dayId], foreignColumns: [day.itineraryId, day.id] }).onDelete("cascade"),
    foreignKey({ name: "travel_leg_from_fk", columns: [t.itineraryId, t.fromId], foreignColumns: [place.itineraryId, place.id] }).onDelete("cascade"),
    foreignKey({ name: "travel_leg_to_fk", columns: [t.itineraryId, t.toId], foreignColumns: [place.itineraryId, place.id] }).onDelete("cascade"),
    index("travel_leg_from_idx").on(t.itineraryId, t.fromId),
    index("travel_leg_to_idx").on(t.itineraryId, t.toId),
  ],
).enableRLS()

/** What Sky found on social media, kept for a week. Says nothing about who searched. */
export const skySearch = pgTable("sky_search", { key: text("key").primaryKey(), posts: jsonb("posts").$type<Post[]>().notNull(), at: at("at").notNull() }, (t) => [index("sky_search_at_idx").on(t.at)]).enableRLS()
