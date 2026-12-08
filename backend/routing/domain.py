from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import asin, cos, isfinite, radians, sin, sqrt
from typing import NamedTuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

Point = tuple[float, float]  # Longitude, latitude.
MI_TO_M = 1609.344
SPACINGS = (10, 25, 50)
LEVELS = ("low", "moderate", "high", "severe", "no_travel", "unknown")
HORIZON_DAYS = 10
MAX_ROUTE_MI = 1500


class PlanError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class Weather:
    wind: float | None
    rain: float | None
    snow: float | None

    def json(self):
        return {
            key: float(visible_reading(value, digits, band)) if value is not None else None
            for key, value, digits, band in (
                ("windMph", self.wind, 1, wind_band),
                ("rainInHr", self.rain, 3, rain_band),
                ("snowInHr", self.snow, 3, snow_band),
            )
        }


def wind_band(wind):
    return sum(wind >= threshold for threshold in (25, 35, 45, 55))


def rain_band(rain):
    return sum(rain >= threshold for threshold in (.10, .25, .50)) + (rain > 1)


def snow_band(snow):
    return sum(snow >= threshold for threshold in (.5, 1, 2)) + (snow > 3)


def visible_reading(value, digits, band):
    # Keep rounded readings on the same side of the boundary as the rule input.
    level = band(value)
    for precision in range(digits, 8):
        display = f"{value:.{precision}f}"
        if band(float(display)) == level:
            return display
    return str(value)


class Assessment(NamedTuple):
    level: int
    reason: str
    rule: str | None = None


def classify(weather, weight):
    if weather is None:
        return Assessment(5, "Forecast unavailable at this checkpoint ETA.")
    measurements = (
        ("wind", weather.wind, 1, wind_band, "mph sustained wind",
         ("", "25–<35 mph wind", "35–<45 mph wind", "45–<55 mph wind", "≥55 mph wind at any payload")),
        ("rain", weather.rain, 3, rain_band, "in/h rain",
         ("", "0.10–<0.25 in/h rain", "0.25–<0.50 in/h rain", "0.50–1.00 in/h rain", ">1.00 in/h rain")),
        ("snow", weather.snow, 3, snow_band, "in/h snow",
         ("", "0.5–<1.0 in/h snow", "1.0–<2.0 in/h snow", "2.0–3.0 in/h snow", ">3.0 in/h snow")),
    )
    drivers, missing = [], []
    for name, value, digits, band, unit, rules in measurements:
        if value is None:
            missing.append(name)
            continue
        level = band(value)
        reading, rule = f"{visible_reading(value, digits, band)} {unit}", rules[level]
        if name == "wind" and level == 3 and weight > 30_000:
            level, rule = 4, "45–<55 mph wind with payload above 30,000 lb"
        elif name == "wind" and level == 2 and weight > 40_000:
            level, rule = 3, "35–<45 mph wind with payload above 40,000 lb"
        drivers.append(Assessment(level, reading, rule))

    level = max((driver.level for driver in drivers), default=0)
    coverage = f" Forecast missing for {', '.join(missing)}." if missing else ""
    if missing and level < 4:
        return Assessment(5, "Incomplete forecast at this checkpoint ETA." + coverage)
    if not level:
        return Assessment(0, "Wind, rain and snow are below elevated-risk thresholds.")
    decisive = [driver for driver in drivers if driver.level == level]
    return Assessment(
        level,
        " and ".join(driver.reason for driver in decisive) + "." + coverage,
        " or ".join(driver.rule for driver in decisive),
    )


def geodesic(a: Point, b: Point) -> float:
    lon1, lat1 = map(radians, a)
    lon2, lat2 = map(radians, b)
    arc = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2
    return 2 * 6_371_008.8 * asin(sqrt(min(1, arc)))


def finite_number(value):
    return type(value) in (int, float) and abs(value) < 1e12 and isfinite(value)


def place(value, field):
    if not isinstance(value, dict):
        raise PlanError("invalid_place", f"Select a place for {field} from the search results.")
    lat, lon, label = value.get("lat"), value.get("lon"), value.get("label")
    if (
        not finite_number(lat) or not -85 <= lat <= 85
        or not finite_number(lon) or not -180 <= lon <= 180
        or not isinstance(label, str) or not 1 <= len(label.strip()) <= 160
    ):
        raise PlanError("invalid_place", f"Choose a valid {field} from the search results.")
    result = {"label": label.strip(), "lat": lat, "lon": lon}
    if isinstance(value.get("id"), str) and 1 <= len(value["id"]) <= 70:
        result["id"] = value["id"]
    tz = value.get("timezone")
    if isinstance(tz, str) and 1 <= len(tz) <= 100:
        try:
            ZoneInfo(tz)
            result["timezone"] = tz
        except (ValueError, ZoneInfoNotFoundError):
            pass
    return result


def trip_preferences(weight, spacing):
    if not finite_number(weight) or not 0 <= weight <= 60_000:
        raise PlanError("invalid_weight", "Enter a load between 0 and 60,000 lb.")
    if type(spacing) is not int or spacing not in SPACINGS:
        raise PlanError("invalid_spacing", "Choose 10, 25 or 50 mile checkpoint spacing.")
    return weight, spacing


def trip_departure(value, now=None):
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            raise ValueError
        parsed = parsed.astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError):
        raise PlanError("invalid_departure", "Choose a departure date and time with a time zone.") from None
    now = now or datetime.now(timezone.utc)
    if not now - timedelta(minutes=10) <= parsed <= now + timedelta(days=HORIZON_DAYS):
        raise PlanError("invalid_departure", f"Choose a departure within the next {HORIZON_DAYS} days.")
    return parsed


def iso(date):
    return date.isoformat(timespec="seconds").replace("+00:00", "Z")
