/**
 * What the browser and the server say to each other: every request body is checked against these on the server,
 * and both sides take their types from here. The endpoints themselves are listed in docs/api.md.
 */
import { z } from "zod"

const MB = 1024 * 1024
export const LIMITS = {
  itineraries: 100,
  /** Planning one itinerary together, with its host and whoever is invited. */
  people: 5,
  /** The same in a trip whose host is on Premium. */
  peoplePremium: 10,
  categories: 100,
  places: 2000,
  days: 400,
  stops: 200,
  avatarBytes: MB / 2,
  bodyBytes: 4 * MB,
  /** One itinerary, as JSON. Vercel can't send an answer over 4.5 MB. */
  itineraryBytes: 4 * MB,
  /** All of someone's itineraries, in the database. */
  accountBytes: 20 * MB,
  /** Sent with a question for Sky: how many, and all of them as base64. */
  files: 4,
  filesLength: 3.4 * MB,
  /** Of a place's notes, how much goes along with a question. The browser cuts them. */
  askedNotes: 300,
} as const

export const AVATAR_TYPES = ["image/webp", "image/png", "image/jpeg"] as const

// Postgres can't store a null character, nor half an emoji (left by cutting text short) in JSON.
const text = (max: number) => z.string().max(max).overwrite((s) => s.replace(/\p{Surrogate}/gu, "\ufffd")).refine((s) => !s.includes("\0"), "Contains a character that can't be saved.")
export const Id = text(100).regex(/^[\w-]+$/)
const Name = text(200).trim().min(1)
// Postgres has no year 0.
const IsoDate = z.iso.date().refine((d) => !d.startsWith("0000"), "Invalid date")

export const Category = z.object({ id: Id, name: Name, color: z.string().regex(/^#[0-9a-f]{6}$/i) })

/** Which meal a place is for. "night" isn't one: it's for bars, clubs and whatever else comes after dinner. */
export const Meal = z.enum(["breakfast", "lunch", "dinner", "night", "unsure"])

/** Whether it has to be booked ahead, and whether that's done. */
export const Booking = z.enum(["needed", "done"])

const Currency = z.string().regex(/^[A-Z]{3}$/)
/** The most is far above any trip, also in rupiah or dong. */
export const Money = z.object({ amount: z.number().min(0).max(1_000_000_000_000), currency: Currency })
/** For everyone together, for the whole trip. */
export const Budget = Money
/** For everyone together, for the whole visit or stay. */
export const Cost = Money.extend({ /** Nobody looked it up: it's about what it costs. */ estimate: z.boolean() })

export const Place = z.object({
  id: Id,
  name: text(500),
  address: text(1000),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  wikidata: text(50).optional(),
  googlePlaceId: text(500).optional(),
  website: text(2000).optional(),
  categoryId: Id,
  meal: Meal.optional(),
  booking: Booking.optional(),
  notes: text(20_000).optional(),
  cost: Cost.optional(),
  /** Milliseconds since 1970, up to the year 9999. */
  createdAt: z.number().int().min(0).max(253_402_300_799_999),
})

export const TravelStep = z.object({
  mode: z.enum(["walk", "bike", "train", "subway", "tram", "bus", "ferry", "flight"]),
  minutes: z.number().min(0),
  line: text(500).optional(),
  from: text(500).optional(),
  to: text(500).optional(),
  toward: text(500).optional(),
})

export const TravelLeg = z.object({
  fromId: Id,
  toId: Id,
  minutes: z.number().min(0),
  steps: z.array(TravelStep).max(100),
  noTransit: z.boolean().optional(),
  others: z.array(z.object({ mode: z.enum(["walk", "bike", "transit"]), minutes: z.number().min(0) })).max(10).optional(),
})

export const Day = z.object({
  id: Id,
  name: Name,
  /** yyyy-mm-dd, or "" for no date. */
  date: z.union([IsoDate, z.literal("")]),
  placeIds: z.array(Id).max(LIMITS.stops),
  legs: z.array(TravelLeg).max(LIMITS.stops).optional(),
})

/** How an itinerary was left: its tab, filters and folded sections. */
export const Display = z.object({
  view: z.enum(["places", "days", "stay"]),
  categoryFilter: text(100),
  dayFilter: text(100),
  collapsedCategories: z.array(Id).max(LIMITS.categories),
  collapsedDays: z.array(Id).max(LIMITS.days),
})

export const StayFilters = z.object({
  currency: Currency,
  price: z.tuple([z.number().min(0), z.number().min(0)]),
  rating: z.number().min(0).max(100),
  stars: z.array(z.number().int().min(1).max(5)).max(5),
  perks: z.array(text(50)).max(20),
  adults: z.number().int().min(1).max(16),
  rooms: z.number().int().min(1).max(8),
  sort: z.enum(["best", "price", "rating", "near"]),
})

/** Everything in an itinerary. Places must be in one of its categories; stops and legs must be its places. */
export const Trip = z.object({
  categories: z.array(Category).max(LIMITS.categories),
  places: z.array(Place).max(LIMITS.places),
  days: z.array(Day).max(LIMITS.days),
  budget: Budget.optional(),
  display: Display,
})

// ---- Request bodies ----

const ItineraryName = text(60).trim().min(1)
export const CreateItinerary = z.object({
  id: Id,
  /** Null until it's named. */
  name: ItineraryName.nullable(),
  /** Its contents, when it comes from a browser or a file. Otherwise it starts with the usual three categories. */
  trip: Trip.optional(),
  /** Open it from now on. */
  open: z.boolean().default(true),
})
export const UpdateItinerary = z.object({ name: ItineraryName, display: Display.partial(), /** `null` clears it. */ budget: Budget.nullable() }).partial()

export const UpdateCategory = Category.omit({ id: true }).partial()

export const CreatePlace = z.object({ place: Place, /** Days to add it to the end of. */ dayIds: z.array(Id).max(LIMITS.days).default([]) })
/** `null` clears an optional field. */
export const UpdatePlace = Place.omit({ id: true, createdAt: true })
  .partial()
  .extend({
    wikidata: Place.shape.wikidata.nullable(),
    googlePlaceId: Place.shape.googlePlaceId.nullable(),
    website: Place.shape.website.nullable(),
    meal: Meal.nullish(),
    booking: Booking.nullish(),
    notes: Place.shape.notes.nullable(),
    cost: Cost.nullish(),
  })

/** A category's places in their new order. Any that aren't listed stay, at the end, and any that aren't in it any more are skipped. */
export const ReorderPlaces = z.object({ placeIds: z.array(Id).max(LIMITS.places) })

/** The same for all categories. */
export const ReorderCategories = z.object({ categoryIds: z.array(Id).max(LIMITS.categories) })

export const CreateDay = Day.pick({ id: true, name: true, date: true })
export const UpdateDay = Day.pick({ name: true, date: true }).partial()
/** All days in their new order, with the same rules as for a category's places. */
export const ReorderDays = z.object({ dayIds: z.array(Id).max(LIMITS.days) })
/** The day's stops in their new order. Any that aren't listed stay, at the end. */
export const ReorderStops = z.object({ placeIds: z.array(Id).max(LIMITS.stops) })
export const ApplyRoute = z.object({ placeIds: z.array(Id).max(LIMITS.stops), legs: z.array(TravelLeg).max(LIMITS.stops) })

export const UpdateMe = z.object({ name: text(100).trim().min(1) })
const Email = text(254).trim().toLowerCase().pipe(z.email())
/** What people give each other to be invited by, like 7F3A91C2. */
export const PublicId = z.string().max(20).trim().toUpperCase().regex(/^[\dA-F]{8}$/)
export const FindPerson = z.union([z.object({ publicId: PublicId }), z.object({ email: Email })])
export type Whom = z.input<typeof FindPerson>
/** Letters and digits in a join code. Without 0, 1, I and O, which look alike. */
export const CODE_LENGTH = 6
export const CODE_CHARACTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
export const MakeCode = z.object({ itineraryId: Id })
export const UseCode = z.object({ code: z.string().length(CODE_LENGTH).regex(/^[a-z\d]+$/i).toUpperCase() })
export const SendInvitation = z.object({ itineraryId: Id }).and(FindPerson)
export const Language = z.enum(["en", "zh", "es"])

/** What Sky can read. Other text files go as plain text. */
export const FILE_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain"] as const

export const StartCheckout = z.object({ plan: z.enum(["plus", "premium"]), every: z.enum(["month", "year"]) })

/** A question for Sky, the AI, with what's planned. */
const AreaRef = z.string().regex(/^a\d{1,4}$/)
const HotelRef = z.string().regex(/^h\d{1,5}$/)
/** The same as in the Stays tab. */
export const PERKS = ["freeCancellation", "breakfastIncluded", "freeWiFi", "kitchen", "parking", "gym", "pool", "spa"] as const

/**
 * Something Sky does with the app itself, the same as a person with the buttons. Only the browser can, as it needs the map,
 * the timetables or what's on the screen. All but "show" come back with a result that Sky goes on from.
 */
export const SkyTool = z.discriminatedUnion("tool", [
  /** "Best route". Without `apply` it's only worked out. */
  z.object({ tool: z.literal("bestRoute"), dayId: Id, apply: z.boolean() }),
  /** "Suggest where to stay", for everything in the trip. */
  z.object({ tool: z.literal("suggestStays") }),
  /** Hotels in some of the suggested areas, with the filters of the Stays tab. What isn't given stays as it's set. */
  z.object({
    tool: z.literal("findStays"),
    areas: z.array(AreaRef).min(1).max(6),
    checkIn: IsoDate.optional(),
    checkOut: IsoDate.optional(),
    /** Turns the other filters off first. */
    fresh: z.boolean(),
    filters: StayFilters.pick({ currency: true, stars: true, adults: true, rooms: true, sort: true })
      .extend({ minNight: z.number().min(0), maxNight: z.number().positive(), /** Out of 10. */ minRating: z.number().min(0).max(10), perks: z.array(z.enum(PERKS)).max(PERKS.length) })
      .partial(),
  }),
  /** Puts one that was found in the trip, on the nights it was found for. */
  z.object({ tool: z.literal("saveStay"), hotel: HotelRef, replaces: Id.nullable() }),
  /** Opens a tab, and a day, category, place or area in it. */
  z.object({ tool: z.literal("show"), view: Display.shape.view, dayId: Id.nullable(), categoryId: Id.nullable(), placeId: Id.nullable(), area: AreaRef.nullable() }),
])

/** What's on the screen, so that "this day" or "the second hotel" says something. Pages that send it can carry out a SkyTool. */
export const Screen = z.object({
  view: Display.shape.view,
  /** What the tab is narrowed down to, and the place that's open. */
  dayId: Id.nullable(),
  categoryId: Id.nullable(),
  placeId: Id.nullable(),
  areas: z.array(z.object({ ref: AreaRef, name: text(200), city: text(200), checkIn: IsoDate.optional(), checkOut: IsoDate.optional(), minutes: z.number(), open: z.boolean() })).max(20),
  /** Of the open area, in the order they're listed. */
  hotels: z.array(z.object({ ref: HotelRef, name: text(500), night: z.number().optional(), currency: Currency, rating: z.number().optional() })).max(12),
})

export const AskSky = z.object({
  question: text(2000).trim().min(1),
  language: Language,
  /** What was asked before in this conversation, oldest first, with what the files showed and the spots it found. It's only kept in the browser. */
  earlier: z.array(z.object({ question: text(2000), files: text(2000).default(""), answer: text(4000), spots: z.array(text(800)).max(20) })).max(30).default([]),
  files: z
    .array(z.object({ type: z.enum(FILE_TYPES), data: z.base64().min(1) }))
    .max(LIMITS.files)
    .refine((files) => files.reduce((sum, f) => sum + f.data.length, 0) <= LIMITS.filesLength, "The files are too big.")
    .default([]),
  trip: z.object({
    /** What they called it, which often says where they're going. Empty until it's named. */
    name: text(60).default(""),
    // Sky can only change what comes with its id. Pages from before it could don't send them.
    places: z
      .array(
        Place.pick({ name: true, address: true, lat: true, lng: true, meal: true, booking: true, cost: true }).extend({
          id: Id.optional(),
          categoryId: Id.optional(),
          /** Only the start of long ones. */
          notes: text(LIMITS.askedNotes).optional(),
        }),
      )
      .max(LIMITS.places),
    days: z
      .array(z.object({ id: Id.optional(), name: Name, date: Day.shape.date, /** Their names. */ stops: z.array(text(500)).max(LIMITS.stops), /** The same ones, by id. */ stopIds: z.array(Id).max(LIMITS.stops).optional() }))
      .max(LIMITS.days),
    categories: z.array(Category.pick({ id: true, name: true })).max(LIMITS.categories).optional(),
    budget: Budget.optional(),
  }),
  /** The date where they are, for "tonight". */
  today: IsoDate.optional(),
  /** For hotel prices: what they last chose under Stay, and the country they're in. */
  stay: StayFilters.pick({ currency: true, adults: true, rooms: true }).extend({ country: z.string().regex(/^[A-Z]{2}$/) }).optional(),
  screen: Screen.optional(),
  /** Going on with the same question, after what Sky asked the app to do. `token` is the one it came with. */
  went: z
    .object({
      token: text(1000),
      done: z.array(text(1000)).max(100),
      /** What the files showed, as they aren't sent again. */
      files: text(2000),
      /** What Sky said so far. */
      said: text(4000),
      results: z.array(z.object({ tool: text(50), result: text(8000) })).max(8),
    })
    .optional(),
})

/** Somewhere people talk about. Only its name is known: the browser finds where it is. */
export const Spot = z.object({
  name: text(200).trim().min(1),
  kind: z.enum(["food", "sight", "stay"]),
  /** Its name as written there, which often finds it when the other doesn't. May be empty. */
  localName: text(200),
  /** Its address as far as a post gives it, to tell branches apart. May be empty. */
  address: text(300),
  /** What someone said about it, retold. Empty for one the traveller asked for by name. */
  said: text(500),
  /** Going there usually takes a reservation or a ticket bought ahead. */
  mustBook: z.boolean().default(false),
  /** The post it comes from. Null for one the traveller asked for by name. */
  source: z.object({ platform: z.enum(["tiktok", "instagram", "youtube"]), url: z.url({ protocol: /^https$/ }), author: text(100) }).nullable(),
})

/** Where Sky's places are, roughly. */
const SkyArea = z.object({
  name: text(200),
  lat: Place.shape.lat,
  lng: Place.shape.lng,
  /** Nothing farther from its middle belongs to it. */
  radiusKm: z.number().positive().max(100),
  /** Of its local names, like "ja". */
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
})

/** The most days Sky plans at once. */
export const TRIP_DAYS = 7
/** The same on Free, where every place of the one answer is still looked up on Google Maps. */
export const TRIP_DAYS_FREE = 3
const DayNumber = z.number().int().min(1).max(60)
/** A new stop, in the order of the day. */
export const TripStop = z.object({
  spot: Spot,
  /** From 1. Null for no day. */
  day: DayNumber.nullable(),
  /** Null for a sight. */
  meal: Meal.exclude(["unsure"]).nullable(),
  /** Only for when another of that day isn't on the map. */
  spare: z.boolean(),
  /** The name of the stop a spare was picked for. */
  instead: text(200).default(""),
  /** The name of what it comes after on a day that has stops already. Empty for the end. */
  after: text(200),
  /** The place it takes over from, which only goes once this one is on the map. */
  replaces: Id.nullable().default(null),
  cost: Cost.optional(),
})

/** Something is given besides "op" and the id: otherwise there's nothing to change. */
const changes = (edit: object) => Object.values(edit).filter((value) => value !== undefined).length > 2

/** One thing Sky changes in the trip. The browser does it with the same actions as the buttons. */
export const SkyEdit = z.discriminatedUnion("op", [
  z.object({ op: z.literal("removePlace"), placeId: Id }),
  /** Off that day only. The place stays saved. */
  z.object({ op: z.literal("removeStop"), dayId: Id, placeId: Id }),
  z
    .object({
      op: z.literal("moveStop"),
      placeId: Id,
      /** Null for a place that's on no day yet. The same as `toDayId` to move it within the day. */
      fromDayId: Id.nullable(),
      toDayId: Id,
      /** The stop it comes after. Null for the end, or with `first` the start. */
      afterId: Id.nullable(),
      first: z.boolean(),
    })
    .refine((e) => e.afterId !== e.placeId && !(e.first && e.afterId), "It can't go there."),
  /** Stops that aren't listed stay on the day. */
  z.object({ op: z.literal("orderDay"), dayId: Id, placeIds: z.array(Id).min(1).max(LIMITS.stops) }),
  /** `null` clears a field. Sky may only have read the start of the notes, and these take the place of all of them. */
  z
    .object({ op: z.literal("updatePlace"), placeId: Id, name: Name.optional(), categoryId: Id.optional() })
    .extend(UpdatePlace.pick({ notes: true, meal: true, booking: true, cost: true }).shape)
    .refine(changes, "Nothing to change."),
  /** With an id, what comes after it can already be about this day. */
  z.object({ op: z.literal("addDay"), id: Id.optional(), name: Name, date: Day.shape.date }),
  z.object({ op: z.literal("updateDay"), dayId: Id, name: Name.optional(), date: Day.shape.date.optional() }).refine(changes, "Nothing to change."),
  /** Its places stay saved. */
  z.object({ op: z.literal("removeDay"), dayId: Id }),
  /** They swap their stops. The names and dates stay where they are. */
  z.object({ op: z.literal("swapDays"), dayId: Id, withDayId: Id }).refine((e) => e.dayId !== e.withDayId, "It's the same day."),
  /** With an id, what comes after it can already go in it. */
  z.object({ op: z.literal("addCategory"), id: Id.optional(), name: Name, color: Category.shape.color.optional() }),
  /** The order in its category. Places that aren't listed stay where they are. */
  z.object({ op: z.literal("orderPlaces"), categoryId: Id, placeIds: z.array(Id).min(1).max(LIMITS.places) }),
  z.object({ op: z.literal("updateCategory"), categoryId: Id, name: Name.optional(), color: Category.shape.color.optional() }).refine(changes, "Nothing to change."),
  /** Deletes its places too. */
  z.object({ op: z.literal("removeCategory"), categoryId: Id }),
  z.object({ op: z.literal("renameTrip"), name: ItineraryName }),
  z.object({ op: z.literal("setBudget"), budget: Budget.nullable() }),
])

/** trivago has a site for each country, like trivago.es, trivago.co.uk and trivago.com.tw, and links to the one people book from. */
export const TRIVAGO_HOST = /(^|\.)trivago\.(com|[a-z]{2}|com?\.[a-z]{2})$/
const TrivagoUrl = z.url({ protocol: /^https$/, hostname: TRIVAGO_HOST }).max(5000)
const Price = Money.shape.amount.positive()
/** A hotel with a price from just now, for everyone and all rooms. */
export const SkyHotel = z
  .object({
    name: text(500).trim().min(1),
    address: text(1000),
    lat: Place.shape.lat,
    lng: Place.shape.lng,
    stars: z.number().int().min(1).max(5).optional(),
    /** Out of 10. */
    rating: z.number().min(0).max(10).optional(),
    night: Price,
    /** For all nights. */
    total: Price,
    nights: z.number().int().min(1).max(366),
    currency: Currency,
    /** Who sells it at this price. */
    site: text(200).trim().min(1),
    url: TrivagoUrl,
    checkIn: IsoDate,
    checkOut: IsoDate,
    photo: TrivagoUrl.optional(),
  })
  .refine((h) => h.checkIn < h.checkOut, "It ends before it starts.")

/** What Sky answers with, one after another. "done" comes last: without it, the answer broke off. */
export const SkyEvent = z.discriminatedUnion("type", [
  /** `sample`: made up, while Sky can't answer yet. */
  z.object({ type: z.literal("start"), sample: z.boolean() }),
  z.object({ type: z.literal("step"), step: z.enum(["planning", "searching", "reading", "pricing", "changing"]) }),
  z.object({ type: z.literal("spots"), area: SkyArea, spots: z.array(Spot).max(20) }),
  /** They asked to have places put in their trip. The browser does it, as only it knows where they are. */
  z.object({
    type: z.literal("add"),
    /** Suggested earlier, asked for by name just now, or in the trip already. `day` is from 1, or null for none. */
    places: z.array(z.object({ name: text(200), day: DayNumber.nullable() })).max(20),
    /** Empty for the usual one. A new name makes a new category. */
    category: text(100),
  }),
  /** They asked for something new in the trip they have, like "a nice restaurant". Its stops follow, and the browser saves each one it finds. */
  z.object({
    type: z.literal("more"),
    area: SkyArea,
    count: z.number().int().min(1).max(10),
    kind: Spot.shape.kind,
    day: DayNumber.nullable(),
    /** Empty for the one the rest of that day is in. */
    category: text(100),
  }),
  /** They asked for a whole trip. Its stops follow, and the browser saves each one it finds. */
  z.object({ type: z.literal("trip"), area: SkyArea, /** Also of its category. */ name: text(100).trim().min(1), days: z.number().int().min(1).max(TRIP_DAYS), /** Of the first day. */ start: Day.shape.date, /** How many days they asked for, when their plan gets fewer than that and fewer than others. */ wanted: z.number().int().min(2).max(365).optional() }),
  z.object({ type: z.literal("stop"), stop: TripStop }),
  /** They asked for a change to what's there. Done in this order. */
  z.object({ type: z.literal("edit"), edits: z.array(SkyEdit).min(1).max(100) }),
  /** Hotels with live prices. They come with where they are, so the browser doesn't look them up. */
  z
    .object({
      type: z.literal("hotels"),
      hotels: z.array(SkyHotel).max(10),
      /** Null only shows them. Otherwise the first goes in the trip: on these days, and in the place of `replaces`. */
      put: z.object({ dayIds: z.array(Id).max(LIMITS.days), replaces: Id.nullable() }).nullable(),
    })
    .refine((e) => !e.put || e.hotels.length > 0, "There's no hotel to add."),
  /** For the app to do, in this order. With `next`, Sky goes on once it's sent back with the results. Only "done" comes after this. */
  z.object({ type: z.literal("use"), tools: z.array(SkyTool).min(1).max(8), next: z.object({ token: z.string(), done: z.array(z.string()) }).nullable() }),
  /** What the files show, to send along with later questions. */
  z.object({ type: z.literal("files"), text: z.string() }),
  z.object({ type: z.literal("answer"), text: z.string() }),
  /** It went wrong after it started. Nothing comes after this. */
  z.object({ type: z.literal("error"), code: z.enum(["unavailable", "internal"]), message: z.string() }),
  z.object({ type: z.literal("done") }),
])
export const UpdateSettings = z
  .object({
    currentItineraryId: Id,
    sidebarWidth: z.number().int().min(100).max(4000),
    routeBikes: z.boolean(),
    stayFilters: StayFilters,
    language: Language,
  })
  .partial()
/** Which of their own itineraries stay editable when the plan keeps fewer. Empty: shared ones first, then the oldest. */
export const KeptTrips = z.object({ ids: z.array(Id).max(LIMITS.itineraries) })

// ---- Types and answers ----

export type Category = z.infer<typeof Category>
export type Money = z.infer<typeof Money>
export type Budget = z.infer<typeof Budget>
export type Cost = z.infer<typeof Cost>
export type Place = z.infer<typeof Place>
export type Spot = z.output<typeof Spot>
export type TripStop = z.output<typeof TripStop>
export type SkyEdit = z.output<typeof SkyEdit>
export type SkyHotel = z.output<typeof SkyHotel>
export type SkyEvent = z.output<typeof SkyEvent>
export type SkyTool = z.output<typeof SkyTool>
export type Screen = z.output<typeof Screen>
export type TravelLeg = z.infer<typeof TravelLeg>
export type Day = z.infer<typeof Day>
export type Display = z.infer<typeof Display>
export type StayFilters = z.infer<typeof StayFilters>
export type Trip = z.infer<typeof Trip>
export type Language = z.infer<typeof Language>

export type User = { id: string; name: string; email: string; image: string | null; /** To be invited by. Only `GET` and `PATCH /me` give it. */ publicId?: string }
export type Settings = {
  currentItineraryId: string | null
  sidebarWidth: number | null
  routeBikes: boolean
  stayFilters: StayFilters | null
  /** Null until they choose one. */
  language: Language | null
}
export type Plan = "free" | "plus" | "premium"
/** What someone's plan allows. The server checks it again for every request; this is for showing it. */
export type Access = {
  /** Null until the plans start: then everyone can do the same. */
  plan: Plan | null
  /** When it ends, if it does. */
  endsAt: string | null
  /** When it's paid for again, if it goes on. */
  renewsAt: string | null
  /** Whether they pay for it themselves, so they can change or cancel it. */
  paid: boolean
  /** How many trips of their own they can have and change. Those they joined don't count. */
  trips: number
  /** How many people a trip they host can have, with them. 0: they can join trips, not host one. */
  people: number
  /** Whose map and search they get: Google's, or OpenStreetMap's, which costs us nothing. */
  maps: "google" | "open"
  /** Whether they see Google's ratings, photos and reviews of places. */
  ratings: boolean
  /** Questions for Sky. Null: no limit. */
  sky: { max: number; left: number; per: "once" | "day" | "month" } | null
  /** Sky waits until they confirm their email address. Never for someone who pays. */
  mustConfirm: boolean
  /** Until then, trips they already have stay editable after a paid plan ended. Null: no grace. */
  graceUntil: string | null
}
export type Me = { user: User; settings: Settings; access: Access; /** Who they are in the metrics, if there are any. */ code: string | null }
export type ItinerarySummary = {
  id: string
  name: string | null
  placeCount: number
  dayCount: number
  createdAt: string
  updatedAt: string
  /** Only when others are in it or invited. */
  role?: "host" | "guest"
  /** Its host's plan doesn't keep it, so it can be read and deleted, but not changed. */
  readOnly?: true
}
export type ItineraryList = {
  currentId: string | null
  itineraries: ItinerarySummary[]
  /** The host's choice of which of their own stay editable. Empty: the default. */
  keptTripIds: string[]
}
export type FullItinerary = Trip & { id: string; name: string | null; createdAt: string; updatedAt: string }
/** What others see of someone. */
export type Person = Pick<User, "name" | "image">
/** Someone in an itinerary. Active: has it open right now. */
export type Member = Person & { isActive: boolean; /** Hasn't accepted yet. Only the host is told. */ isInvited?: true }
/** Moves whenever something in the itinerary changes. `readOnly` is also sent so a grace ending is noticed without a write. */
export type ItineraryVersion = { updatedAt: string; readOnly?: true }
/** Where a browser hears at once that an itinerary changed, until the name changes. Null: ask for the version, as before. */
export type Live = { url: string; key: string; topic: string; until: string }
export type LiveTicket = { live: Live | null }
export type MemberList = { people: Member[] }
export type FoundPerson = { person: Person | null }
/** What someone sees of an itinerary before they join it. The host is the first of `people`. */
export type Invitation = { id: string; name: string | null; people: Person[]; dayCount: number; categories: { id: string; name: string; placeCount: number }[] }
export type JoinCode = { code: string; endsAt: string }
export type InvitationList = { invitations: Invitation[] }
/** Which ways of signing in are set up on this server. */
export type Config = { google: boolean; apple: boolean; passwordReset: boolean; /** Google and Apple also work from the Mac app. */ macApp: boolean; /** Plans can be bought. */ payments: boolean; /** For counting visits with PostHog, and whether to ask before that. */ metrics: { key: string; askFirst: boolean } | null }
/** A page at Polar to go to. */
export type PageLink = { url: string }

export type ErrorCode = "bad_request" | "unauthorized" | "forbidden" | "not_found" | "conflict" | "too_large" | "limit_reached" | "plan_required" | "unconfirmed" | "unavailable" | "internal"
export type ApiError = { error: { code: ErrorCode; message: string } }

export const FIRST_CATEGORIES: Category[] = [
  { id: "destinations", name: "Destinations", color: "#ef4444" },
  { id: "stays", name: "Accommodations", color: "#10b981" },
  { id: "eat", name: "Restaurants", color: "#f59e0b" },
]
/** Sections start folded. */
export const FIRST_DISPLAY: Display = {
  view: "places",
  categoryFilter: "all",
  dayFilter: "all",
  collapsedCategories: FIRST_CATEGORIES.map((c) => c.id),
  collapsedDays: [],
}
