import { useEffect, useRef, useState } from "react"
import { CheckIcon, ExternalLinkIcon, PlusIcon } from "lucide-react"
import { AirbnbLogo } from "@/components/logos"
import { MapCarousel, PHOTO_CHIP, PhotoCard } from "@/components/map-carousel"
import type { StayState } from "@/hooks/use-stay"
import { formatDayDate, formatDistance } from "@/lib/geo"
import { ROUTE_BLUE } from "@/lib/pins"
import { usePlaceInfo } from "@/lib/place-info"
import { airbnbUrl, hotelsUrl, isSaved, kindOf, type Region, type Stay } from "@/lib/stay"
import { formatPrice } from "@/lib/hotels"
import type { Category, Place } from "@/lib/types"
import { cn } from "@/lib/utils"
import { locale, t } from "@/lib/i18n"

const CHIP_BUTTON = cn(
  PHOTO_CHIP,
  "flex items-center gap-1 transition-[background-color,scale] duration-150 hover:bg-black/80 active:scale-[0.97] motion-reduce:active:scale-100 [&_svg]:size-3",
)

/** Places to stay in the chosen area, on the same cards as a day's stops. */
export function StayCarousel({
  region,
  stay,
  places,
  category,
  onSave,
  readOnly = false,
}: {
  region: Region
  stay: StayState
  places: Place[]
  /** The category that saved stays go in. */
  category?: Category
  onSave: (stay: Stay) => void
  readOnly?: boolean
}) {
  const { selectStay, selectRegion } = stay
  const regions = stay.regions ?? []
  const at = regions.findIndex((r) => r.id === region.id)
  const index = region.stays.findIndex((s) => s.id === stay.stayId)
  const goStay = (delta: number) => {
    const next = region.stays[index < 0 ? (delta > 0 ? 0 : region.stays.length - 1) : index + delta]
    if (next) selectStay(next.id)
  }
  const regionStep = (delta: number) => {
    const next = regions[at + delta]
    return next && (() => selectRegion(next.id))
  }

  return (
    <MapCarousel
      // Each area starts from its first card.
      key={region.id}
      title={region.name}
      date={region.checkIn && region.checkOut ? `${formatDayDate(region.checkIn)} – ${formatDayDate(region.checkOut)}` : undefined}
      status={t("Area {i} of {n}", { i: at + 1, n: regions.length })}
      activeIndex={index}
      previous={{ label: t("Previous Area"), onClick: regionStep(-1) }}
      next={{ label: t("Next Area"), onClick: regionStep(1) }}
      onArrow={goStay}
    >
      <HomesCard region={region} />
      {region.stays.map((s, i) => (
        <StayCard
          key={s.id}
          stay={s}
          index={i}
          region={region}
          currency={stay.filters.currency}
          category={category}
          active={i === index}
          saved={isSaved(s, places)}
          onSelect={() => selectStay(s.id)}
          onSave={() => onSave(s)}
          readOnly={readOnly}
        />
      ))}
    </MapCarousel>
  )
}

/** Airbnb's listings can't be shown here, so this card opens them, behind a photo of the area. */
function HomesCard({ region }: { region: Region }) {
  const info = usePlaceInfo({ name: region.name, address: region.city, lat: region.lat, lng: region.lng })
  return (
    <PhotoCard
      index={-1}
      at={region}
      loading={info === undefined}
      photo={info?.image ? { image: info.image, credit: info.credit } : null}
      badge={<AirbnbLogo className="size-[1.1rem]" />}
      badgeColor="#ff385c"
      title={t("Homes in {name}", { name: region.name })}
      meta="Airbnb"
      metaColor="#ff385c"
      description={t(region.checkIn ? "See every home in this area for your dates." : "See every home in this area. Date your days to search for the right nights.")}
      href={airbnbUrl(region)}
      overlay={
        <a href={hotelsUrl(region)} target="_blank" rel="noreferrer" className={cn(CHIP_BUTTON, "absolute top-2 right-2")}>
          {t("Hotel prices")}
          <ExternalLinkIcon />
        </a>
      }
    />
  )
}

/** Guests' score, what the cheapest deal includes, and what the hotel has. */
function describe({ rating, reviews, amenities, deals }: Stay) {
  const perks = deals?.[0]?.perks ?? []
  return [
    rating && (reviews ? t("{rating}/10 from {n} reviews", { rating: rating.toFixed(1), n: reviews.toLocaleString(locale()) }) : t("{rating}/10", { rating: rating.toFixed(1) })),
    perks.includes("freeCancellation") && t("Free Cancellation"),
    perks.includes("breakfastIncluded") && t("Breakfast Included"),
    amenities,
  ]
    .filter(Boolean)
    .join(" · ")
}

function StayCard({
  stay,
  index,
  region,
  currency,
  category,
  active,
  saved,
  onSelect,
  onSave,
  readOnly = false,
}: {
  stay: Stay
  index: number
  region: Region
  currency: string
  category?: Category
  active: boolean
  saved: boolean
  onSelect: () => void
  onSave: () => void
  readOnly?: boolean
}) {
  // There can be a couple of dozen cards, so each looks up its photo only once it's nearly on screen.
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(([e]) => e.isIntersecting && setNear(true), { rootMargin: "0px 320px" })
    if (ref.current) observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  const info = usePlaceInfo(stay, { enabled: near && !stay.photo, nearby: true })
  const deal = stay.deals?.[0]

  return (
    <div ref={ref} className="flex shrink-0">
      <PhotoCard
        index={index}
        active={active}
        at={stay}
        loading={!stay.photo && info === undefined}
        photo={stay.photo ? { image: stay.photo } : info?.image ? { image: info.image, credit: info.credit } : null}
        corner={!stay.photo && info?.nearby ? t("Nearby photo") : null}
        badge={index + 1}
        badgeColor={ROUTE_BLUE}
        title={stay.name}
        meta={`${kindOf(stay)} · ${t("{distance} from {name}", { distance: formatDistance(stay.km), name: region.name })}`}
        metaColor={category?.color}
        highlight={
          deal && (
            <span className="flex items-baseline gap-1.5 truncate text-xs">
              <b className="text-sm font-semibold tabular-nums">{formatPrice(deal.night, currency)}</b> {t("a night")}
              <span className="truncate text-muted-foreground tabular-nums">
                {deal.total > deal.night && `· ${t("{price} total", { price: formatPrice(deal.total, currency) })} `}{t("on {site}", { site: deal.site })}
              </span>
            </span>
          )
        }
        description={deal ? describe(stay) : (info?.description ?? stay.address)}
        onClick={onSelect}
        overlay={
          <div className="absolute top-2 right-2 flex gap-1">
            <a
              href={deal?.url ?? hotelsUrl(region, stay)}
              target="_blank"
              rel="noreferrer"
              aria-label={t(deal ? "View the deal for {name} on trivago" : "Prices for {name} on Google Hotels", { name: stay.name })}
              className={CHIP_BUTTON}
            >
              {t(deal ? "View Deal" : "Prices")}
              <ExternalLinkIcon />
            </a>
            {!readOnly && (
            <button type="button" disabled={saved} onClick={onSave} aria-label={t(saved ? "{name} is saved" : "Save {name}", { name: stay.name })} className={CHIP_BUTTON}>
              {saved ? <CheckIcon /> : <PlusIcon />}
              {t(saved ? "Saved" : "Save")}
            </button>
            )}
          </div>
        }
      />
    </div>
  )
}
