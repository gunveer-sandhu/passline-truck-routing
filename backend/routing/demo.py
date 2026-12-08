import json
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from math import exp, sin
from pathlib import Path
from zoneinfo import ZoneInfo

from .domain import Weather, geodesic
from .geometry import Road
from .planning import build_plan

ORIGIN = {"id": "5809844", "label": "Seattle, WA", "lat": 47.60621, "lon": -122.33207,
          "timezone": "America/Los_Angeles"}
DESTINATION = {"id": "5811696", "label": "Spokane, WA", "lat": 47.65878, "lon": -117.42605,
               "timezone": "America/Los_Angeles"}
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


def build_demo(weight, spacing):
    local = datetime.now(ZoneInfo(ORIGIN["timezone"]))
    departure = (local + timedelta(days=1)).replace(hour=8, minute=0, second=0, microsecond=0)
    departure = departure.astimezone(timezone.utc)

    def lookup(point, eta):
        return simulated_weather(point, (eta - departure).total_seconds() / 3600)

    return build_plan(
        captured_roads(), ORIGIN, DESTINATION, departure, weight, spacing,
        mode="demo", lookup=lookup, landmark=landmark,
    )
