import json
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from math import exp, sin
from pathlib import Path
from zoneinfo import ZoneInfo

from .domain import MI_TO_M, Weather, geodesic
from .geometry import Road
from .planning import build_plan

ORIGIN = {"id": "5809844", "label": "Seattle, WA", "lat": 47.60621, "lon": -122.33207,
          "timezone": "America/Los_Angeles"}
DESTINATION = {"id": "5811696", "label": "Spokane, WA", "lat": 47.65878, "lon": -117.42605,
               "timezone": "America/Los_Angeles"}
FORECAST_EPOCH = datetime(2026, 1, 22, 8, tzinfo=ZoneInfo(ORIGIN["timezone"])).astimezone(timezone.utc)
DEPARTURE_OFFSETS = (0, 12)
LANDMARKS = {
    "Snoqualmie Pass": (-121.413, 47.424),
    "Cle Elum": (-120.938, 47.195),
    "Ellensburg": (-120.548, 46.982),
    "Vantage": (-119.985, 46.949),
    "Moses Lake": (-119.278, 47.131),
    "Othello": (-119.175, 46.825),
    "Ritzville": (-118.382, 47.127),
    "Stevens Pass": (-121.088, 47.745),
    "Leavenworth": (-120.661, 47.596),
    "Waterville": (-120.072, 47.648),
    "Coulee City": (-119.287, 47.612),
    "Davenport": (-118.149, 47.655),
}


@lru_cache(maxsize=1)
def captured_roads():
    # These Valhalla/OpenStreetMap truck routes are bundled for offline review.
    capture = json.loads(Path(__file__).with_name("demo_roads.json").read_text(encoding="utf-8"))
    roads = []
    for route in capture:
        longitude, latitude, miles, seconds = zip(*route["vertices"])
        roads.append(Road(route["name"], tuple(zip(longitude, latitude)), miles, seconds))
    return roads


def simulated_weather(point, hours):
    lon, lat = point

    def pulse(x, y, width, height):
        return exp(-.5 * (((lon - x) / width) ** 2 + ((lat - y) / height) ** 2))

    plains = pulse(-119.61 + .067 * hours, 47.10 + .003 * hours, .50, .14) * exp(-hours / 65)
    north_pass = pulse(-121.20 + .026 * hours, 47.78, .33, .15) * exp(-hours / 32)
    south_pass = pulse(-121.38 + .022 * hours, 47.42, .40, .17) * exp(-hours / 35)
    front = pulse(-123.95 + .100 * hours, 47.45, .62, .68) * exp(-((hours - 29) / 23) ** 2)
    return Weather(
        wind=13 + 41 * plains + 18 * north_pass + 15 * south_pass + 22 * front + 2 * sin(hours / 5),
        rain=.025 + .25 * plains + .31 * front,
        snow=2.70 * north_pass + .79 * south_pass + .37 * front,
    )


def landmark(point, index, count):
    if index == 0:
        return {"label": ORIGIN["label"]}
    if index == count - 1:
        return {"label": DESTINATION["label"]}
    distance, name = min((geodesic(point, coords), name) for name, coords in LANDMARKS.items())
    return {"label": name} if distance < 8500 else {}


def blocked_weather(point, hours):
    # Sample three distinct stretches after the corridors have separated.
    if geodesic(point, (-118.785, 47.086)) < 15 * MI_TO_M:
        return Weather(55.8, None, 0)
    if geodesic(point, (-118.711, 46.813)) < 15 * MI_TO_M:
        return Weather(17, 1.07, 0)
    if geodesic(point, (-120.738, 47.754)) < 17 * MI_TO_M:
        return Weather(17, None, None)
    return Weather(17 + 3 * sin(hours / 8), .02, .03)


def mountain_snow(point, hours):
    distance = geodesic(point, LANDMARKS["Snoqualmie Pass"]) / (12 * MI_TO_M)
    intensity = exp(-.5 * (distance ** 2 + (hours / 22) ** 2))
    return Weather(wind=16, rain=.025, snow=.03 + 3.58 * intensity)


def passing_rain(point, hours):
    lon, lat = point
    center_lon, center_lat = LANDMARKS["Moses Lake"]
    # The rain peaks west of Moses Lake three hours into the replay.
    east_west = (lon - (center_lon - .18)) / .44
    north_south = (lat - center_lat) / .095
    elapsed = (hours - 3) / 2.2
    intensity = exp(-.5 * (east_west ** 2 + north_south ** 2 + elapsed ** 2))
    return Weather(wind=16, rain=.025 + .85 * intensity, snow=.03)


SCENARIOS = {
    "washington": simulated_weather,
    "no-safe-route": blocked_weather,
    "mountain-snow": mountain_snow,
    "passing-rain": passing_rain,
}


def build_demo(weight, spacing, departure_offset_hours=0, scenario="washington"):
    departure = FORECAST_EPOCH + timedelta(hours=departure_offset_hours)
    weather_at = SCENARIOS[scenario]

    def lookup(point, eta):
        return weather_at(point, (eta - FORECAST_EPOCH).total_seconds() / 3600)

    plan = build_plan(
        captured_roads(), ORIGIN, DESTINATION, departure, weight, spacing,
        mode="demo", lookup=lookup, landmark=landmark, forecast_start=FORECAST_EPOCH,
    )
    plan["sample"] = {"scenario": scenario, "departureOffsetHours": departure_offset_hours}
    return plan
