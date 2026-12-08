from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import asin, cos, isfinite, radians, sin, sqrt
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
    wind: float
    rain: float
    snow: float

    def json(self):
        return {
            "windMph": round(self.wind, 2),
            "rainInHr": round(self.rain, 3),
            "snowInHr": round(self.snow, 3),
        }


def classify(weather, weight):
    if weather is None:
        return 5, "Forecast unavailable at this checkpoint ETA."
    wind, rain, snow = weather.wind, weather.rain, weather.snow
    # Interior rain/snow thresholds start the higher tier. The top printed
    # thresholds are inclusive Severe because the brief uses strict > for No Travel.
    wind_risk = sum(wind >= threshold for threshold in (25, 35, 45, 55))
    rain_risk = sum(rain >= threshold for threshold in (.10, .25, .50)) + (rain > 1)
    snow_risk = sum(snow >= threshold for threshold in (.5, 1, 2)) + (snow > 3)
    wind_reason = f"{wind:.1f} mph wind"
    if wind_risk == 3 and weight > 30_000:
        wind_risk = 4
        wind_reason += " with a load above 30,000 lb"
    elif wind_risk == 2 and weight > 40_000:
        wind_risk = 3
        wind_reason += " with a load above 40,000 lb"
    drivers = (
        (wind_risk, wind_reason),
        (rain_risk, f"{rain:.3f} in/hr rain"),
        (snow_risk, f"{snow:.3f} in/hr snow"),
    )
    risk = max(level for level, _ in drivers)
    if not risk:
        return 0, "Wind, rain and snow are below elevated-risk thresholds."
    return risk, " and ".join(reason for level, reason in drivers if level == risk) + "."


def disturbance(weather, weight):
    risk, _ = classify(weather, weight)
    if risk == 5:
        return None
    if risk == 0:
        return round(.23 * max(weather.wind / 25, weather.rain / .10, weather.snow / .5), 3)
    return (0, .42, .61, .81, 1)[risk]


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
