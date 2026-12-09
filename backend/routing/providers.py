import hashlib
import json
import logging
import os
import re
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http.client import HTTPException
from math import floor
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from django.core.cache import cache

from .domain import MAX_ROUTE_MI, MI_TO_M, PlanError, Weather, finite_number
from .geometry import Road, covers_same_corridor

logger = logging.getLogger(__name__)
ROUTING_URL = os.getenv("VALHALLA_URL", "https://valhalla1.openstreetmap.de/route")
WEATHER_URL = os.getenv("WEATHER_API_URL", "https://api.open-meteo.com/v1/forecast")
GEOCODING_URL = os.getenv("GEOCODING_API_URL", "https://geocoding-api.open-meteo.com/v1/search")
USER_AGENT = "Passline/1.1 (truck route assessment)"
VALHALLA_REQUEST = Lock()
VALHALLA_LAST_STARTED = 0.0
WEATHER_FIELDS = ("wind_speed_10m", "rain", "showers", "snowfall")
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
US_REGIONS = dict(
    entry.split("=", 1) for entry in (
        "AL=Alabama|AK=Alaska|AZ=Arizona|AR=Arkansas|CA=California|CO=Colorado|CT=Connecticut|"
        "DE=Delaware|DC=District of Columbia|FL=Florida|GA=Georgia|HI=Hawaii|ID=Idaho|IL=Illinois|"
        "IN=Indiana|IA=Iowa|KS=Kansas|KY=Kentucky|LA=Louisiana|ME=Maine|MD=Maryland|MA=Massachusetts|"
        "MI=Michigan|MN=Minnesota|MS=Mississippi|MO=Missouri|MT=Montana|NE=Nebraska|NV=Nevada|"
        "NH=New Hampshire|NJ=New Jersey|NM=New Mexico|NY=New York|NC=North Carolina|ND=North Dakota|"
        "OH=Ohio|OK=Oklahoma|OR=Oregon|PA=Pennsylvania|RI=Rhode Island|SC=South Carolina|SD=South Dakota|"
        "TN=Tennessee|TX=Texas|UT=Utah|VT=Vermont|VA=Virginia|WA=Washington|WV=West Virginia|"
        "WI=Wisconsin|WY=Wyoming"
    ).split("|")
)
US_REGION_CODES = {name.casefold(): code for code, name in US_REGIONS.items()}


class ProviderError(Exception):
    def __init__(self, status=None):
        self.status = status
        super().__init__(f"Upstream HTTP {status}" if status else "Upstream did not return valid data")


def fetch(url, params, ttl, *, valhalla=False, timeout=5, budget=None):
    if budget:
        budget.remaining()
    endpoint = url + "?" + urlencode(params)
    key = "provider:" + hashlib.sha256(endpoint.encode()).hexdigest()
    cached = cache.get(key)
    if cached is not None:
        return cached
    headers = {"User-Agent": USER_AGENT}
    if valhalla and "openstreetmap.de/" in url:
        headers["X-Client-Id"] = "passline-assessment"
        # The shared FOSSGIS endpoint is intended for low-volume use.
        global VALHALLA_LAST_STARTED
        with VALHALLA_REQUEST:
            wait = max(0, 1.0 - monotonic() + VALHALLA_LAST_STARTED)
            if budget:
                budget.wait(wait)
            else:
                sleep(wait)
            VALHALLA_LAST_STARTED = monotonic()
    if budget:
        timeout = min(timeout, budget.remaining())
    deadline = monotonic() + timeout
    try:
        with urlopen(Request(endpoint, headers=headers), timeout=timeout) as response:
            body = bytearray()
            while True:
                if budget:
                    budget.remaining()
                if monotonic() >= deadline:
                    raise ProviderError()
                chunk = response.read1(64 * 1024)
                if not chunk:
                    break
                body.extend(chunk)
                if len(body) > MAX_RESPONSE_BYTES:
                    raise ProviderError()
            if monotonic() >= deadline:
                raise ProviderError()
            payload = json.loads(body)
    except HTTPError as exc:
        raise ProviderError(exc.code) from exc
    except (URLError, TimeoutError, ValueError, OSError, HTTPException) as exc:
        raise ProviderError() from exc
    if not isinstance(payload, (dict, list)) or isinstance(payload, dict) and payload.get("error"):
        raise ProviderError()
    cache.set(key, payload, ttl)
    return payload


def search_places(query):
    city, separator, suffix = query.partition(",")
    region = suffix.split(",", 1)[0].strip()
    if not separator and re.search(r"\s[A-Z]{2}$", query, re.IGNORECASE):
        city, region = query.rsplit(maxsplit=1)
    state_code = US_REGION_CODES.get(region.casefold(), region.upper())
    state_name = US_REGIONS.get(state_code)
    params = {"name": city.strip() if state_name else query, "count": 60 if state_name else 12,
              "language": "en", "countryCode": "US"}
    try:
        results = fetch(GEOCODING_URL, params, 86_400)
        places = []
        for item in results.get("results", []):
            if not (item.get("feature_code", "").startswith("PPL") or item.get("postcodes")):
                continue
            admin = item.get("admin1", "")
            if item.get("country_code") != "US" or state_name and admin.casefold() != state_name.casefold():
                continue
            region = US_REGION_CODES.get(admin.casefold(), admin or "US")
            label = ", ".join(dict.fromkeys([item["name"], region]))
            places.append({
                "id": str(item["id"]),
                "label": label,
                "lat": item["latitude"],
                "lon": item["longitude"],
                **({"timezone": item["timezone"]} if "timezone" in item else {}),
            })
            if len(places) == 7:
                break
        return places
    except (ProviderError, KeyError, TypeError, AttributeError) as exc:
        logger.info("Geocoding provider unavailable (%s)", type(exc).__name__)
        raise PlanError("places_unavailable", "Place search is temporarily unavailable. Try again soon.", 503) from exc


def provider_road(payload):
    distance, duration = payload["distance"], payload["duration"]
    if not all(finite_number(value) and value > 0 for value in (distance, duration)):
        raise ValueError("Invalid route length or duration")
    steps = [step for leg in payload["legs"] for step in leg["steps"]]
    refs = Counter()
    for step in steps:
        if not all(finite_number(value) and value >= 0 for value in (step["distance"], step["duration"])):
            raise ValueError("Invalid maneuver length or duration")
        for value in step.get("ref", "").split(";"):
            # Remove travel direction to keep I-90 East and I-90 West grouped.
            ref = re.sub(r"\s+(North|South|East|West)$", "", value.strip())
            if ref:
                normalized = re.sub(r"^(I|US|SR)\s+(\d)", r"\1-\2", ref)
                refs[normalized] += step["distance"]
    primary = [ref for ref, length in refs.most_common(2) if length >= .09 * distance]
    name = " / ".join(primary)
    return Road.from_steps(
        name,
        [(step["geometry"]["coordinates"], step["distance"], step["duration"]) for step in steps],
        distance,
        duration,
    )


def valhalla_routes(origin, destination, options, *, budget=None):
    request = {
        "locations": [{"lat": p["lat"], "lon": p["lon"]} for p in (origin, destination)],
        "costing": "truck",
        "costing_options": {"truck": {"exclude_unpaved": 1, **options}},
        "alternates": 2,
        "format": "osrm",
        "shape_format": "geojson",
        "directions_type": "maneuvers",
    }
    data = fetch(ROUTING_URL, {"json": json.dumps(request, separators=(",", ":"))}, 21_600,
                 valhalla=True, timeout=4 if options else 7, budget=budget)
    if not isinstance(data, dict):
        raise ProviderError()
    if data.get("code") == "NoRoute":
        return []
    if not isinstance(data.get("routes"), list):
        raise ProviderError()
    roads = []
    for payload in data.get("routes", []):
        try:
            roads.append(provider_road(payload))
        except (KeyError, ValueError, TypeError, ZeroDivisionError):
            logger.warning("Skipped an invalid road response")
    return roads


def truck_routes(origin, destination, *, budget=None):
    try:
        direct = valhalla_routes(origin, destination, {}, budget=budget)
    except (ProviderError, AttributeError) as exc:
        status = getattr(exc, "status", None)
        if status == 400:
            raise PlanError("no_routes", "No truck route found between these places. Check the locations.", 422) from exc
        raise PlanError("routes_unavailable", "Routing is temporarily unavailable. Try again soon.", 503) from exc
    if not direct:
        raise PlanError("no_routes", "No truck route found between these places.", 422)
    direct = [road for road in direct if road.miles[-1] <= MAX_ROUTE_MI]
    if not direct:
        raise PlanError("trip_too_long", f"Choose a trip of up to {MAX_ROUTE_MI:,} routed miles.", 422)
    routes = []
    fastest = min(road.seconds[-1] for road in direct)

    def add_distinct(candidates):
        for road in sorted(candidates, key=lambda candidate: candidate.seconds[-1]):
            if budget:
                budget.remaining()
            if len(routes) == 3:
                break
            if road.miles[-1] > MAX_ROUTE_MI or road.seconds[-1] > fastest * 1.6:
                continue
            if not any(covers_same_corridor(road, existing) for existing in routes):
                routes.append(road)

    add_distinct(direct)
    for options in ({"shortest": True}, {"use_highways": .2}):
        if len(routes) >= 3 or budget and budget.remaining() < 6:
            break
        try:
            add_distinct(valhalla_routes(origin, destination, options, budget=budget))
        except (ProviderError, AttributeError):
            break  # Preserve verified routes if the provider rejects a fallback strategy.
    return routes


def weather_key(point):
    return tuple(round(value, 3) for value in point)


def measurement(value):
    return value if finite_number(value) and value >= 0 else None


@dataclass(frozen=True)
class HourlyWeather:
    start: int
    wind: list
    rain: list
    showers: list
    snow: list

    def at(self, moment):
        location = (moment.timestamp() - self.start) / 3600
        lo = floor(location)
        if not 0 <= lo < len(self.wind):
            return None
        end = lo + 1
        fraction = location - lo
        # Wind is an instantaneous 10 m model value. Precipitation is the
        # preceding hour total at each timestamp, so use the next bucket end.
        wind_a = measurement(self.wind[lo])
        wind_b = measurement(self.wind[end]) if end < len(self.wind) else None
        wind = wind_a if not fraction else (
            wind_a + fraction * (wind_b - wind_a) if wind_a is not None and wind_b is not None else None
        )
        rain, snow = None, None
        if end < len(self.wind):
            large_scale = measurement(self.rain[end])
            convective = measurement(self.showers[end])
            snowfall = measurement(self.snow[end])
            if large_scale is not None and convective is not None:
                # Remove conversion noise before comparing exact rain thresholds.
                rain = round((large_scale + convective) / 25.4, 12)
            if snowfall is not None:
                snow = snowfall / 2.54
        return Weather(wind, rain, snow) if any(value is not None for value in (wind, rain, snow)) else None


def fetch_weather_batch(points, start_day, end_day, *, budget=None):
    params = {
        "latitude": ",".join(f"{point[1]:.3f}" for point in points),
        "longitude": ",".join(f"{point[0]:.3f}" for point in points),
        "hourly": ",".join(WEATHER_FIELDS),
        "timeformat": "unixtime",
        "wind_speed_unit": "mph",
        "timezone": "GMT",
        "start_date": start_day,
        "end_date": end_day,
    }
    timeout = min(5, budget.remaining() - 1) if budget else 5
    if timeout <= 0:
        return {}
    try:
        payload = fetch(WEATHER_URL, params, 900, timeout=timeout, budget=budget)
    except ProviderError as exc:
        logger.info("Hourly weather batch unavailable (%s)", exc)
        return {}
    response = payload if isinstance(payload, list) else [payload]
    if len(response) != len(points):
        logger.warning("Unexpected weather location count")
        return {}
    data = {}
    for point, item in zip(points, response):
        try:
            hourly = item["hourly"]
            timestamps = hourly["time"]
            if len(timestamps) < 2 or not all(t == timestamps[0] + i * 3600 for i, t in enumerate(timestamps)):
                continue
            missing = [None] * len(timestamps)
            series = []
            for field in WEATHER_FIELDS:
                values = hourly.get(field)
                series.append(values if isinstance(values, list) and len(values) == len(timestamps) else missing)
            data[point] = HourlyWeather(timestamps[0], *series)
        except (KeyError, IndexError, TypeError, ValueError):
            logger.info("Skipped a weather location without a valid hourly series")
    return data


def live_weather(points_all, start, end, *, budget=None):
    points = list(dict.fromkeys(weather_key(point) for point in points_all))
    batches = [points[i:i + 36] for i in range(0, len(points), 36)]
    start_day, end_day = start.date().isoformat(), end.date().isoformat()
    hourly = {}
    with ThreadPoolExecutor(max_workers=4) as workers:
        for batch in workers.map(lambda batch: fetch_weather_batch(batch, start_day, end_day, budget=budget), batches):
            hourly.update(batch)

    def lookup(point, moment):
        series = hourly.get(weather_key(point))
        return series.at(moment) if series else None

    return lookup
