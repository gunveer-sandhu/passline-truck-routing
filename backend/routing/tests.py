import json
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.test import SimpleTestCase

from .demo import DESTINATION, ORIGIN
from .domain import MI_TO_M, Weather, classify
from .geometry import Road
from .planning import build_plan
from .providers import HourlyWeather

DEPARTURE = datetime(2026, 12, 9, 16, tzinfo=timezone.utc)


def road(name="Sample", lon=-120.0, seconds=3600, miles=60):
    return Road.from_steps(
        name,
        [
            ([(lon, 47.0), (lon + .1, 47.0)], 10 * MI_TO_M, 1800),
            ([(lon + .1, 47.0), (lon + .3, 47.0)], (miles - 10) * MI_TO_M, seconds - 1800),
        ],
        miles * MI_TO_M,
        seconds,
    )


class RiskTests(SimpleTestCase):
    def test_exact_thresholds_and_strict_load_escalations(self):
        cases = [
            ((24.99, 0, 0), 60_000, 0), ((25, 0, 0), 0, 1), ((34.99, 0, 0), 60_000, 1),
            ((35, 0, 0), 40_000, 2), ((35, 0, 0), 40_001, 3), ((44.99, 0, 0), 40_001, 3),
            ((45, 0, 0), 30_000, 3), ((45, 0, 0), 30_001, 4), ((54.99, 0, 0), 0, 3),
            ((55, 0, 0), 0, 4),
            ((0, .0999, 0), 0, 0), ((0, .10, 0), 0, 1), ((0, .25, 0), 0, 2),
            ((0, .50, 0), 0, 3), ((0, 1, 0), 0, 3), ((0, 1.001, 0), 0, 4),
            ((0, 0, .499), 0, 0), ((0, 0, .5), 0, 1), ((0, 0, 1), 0, 2),
            ((0, 0, 2), 0, 3), ((0, 0, 3), 0, 3), ((0, 0, 3.001), 0, 4),
            ((55, .5, 2), 0, 4), ((10, .01, 3.1), 0, 4),
        ]
        for fields, weight, expected in cases:
            with self.subTest(fields=fields, weight=weight):
                self.assertEqual(classify(Weather(*fields), weight)[0], expected)
        self.assertEqual(classify(None, 0)[0], 5)

    def test_hourly_accumulations_and_wind_interpolation(self):
        series = HourlyWeather(int(DEPARTURE.timestamp()), [20, 40, 50], [0, 5.08, 25.4], [0, 2.54, 0],
                               [0, 2.54, None])
        self.assertIsNone(series.at(DEPARTURE - timedelta(seconds=1)))
        half_hour = series.at(DEPARTURE + timedelta(minutes=30))
        self.assertEqual(half_hour.wind, 30)
        self.assertAlmostEqual(half_hour.rain, .3)
        self.assertEqual(half_hour.snow, 1)
        self.assertIsNone(series.at(DEPARTURE + timedelta(hours=1)))


class PlanningTests(SimpleTestCase):
    def test_checkpoint_distances_nonlinear_eta_and_partial_final_miles(self):
        result = build_plan([road()], ORIGIN, DESTINATION, DEPARTURE, 0, 25, mode="live",
                            lookup=lambda point, moment: Weather(40 if point[0] > -119.71 else 20, 0, 0))
        route = result["routes"][0]
        self.assertEqual([cp["distanceMi"] for cp in route["checkpoints"]], [0, 25, 50, 60])
        self.assertEqual(route["checkpoints"][1]["eta"], "2026-12-09T16:39:00Z")
        self.assertEqual(route["checkpoints"][-1]["eta"], route["arrival"])
        self.assertEqual(route["summary"]["highMi"], 5)
        self.assertEqual(route["summary"]["lowMi"], 55)
        self.assertEqual(route["summary"]["averageRisk"], .167)
        self.assertEqual(route["segments"][0]["geometry"][-1], route["segments"][1]["geometry"][0])

    def test_exact_distance_endpoint_included_once_at_each_spacing(self):
        plan_road = road(miles=50)
        for spacing in (10, 25, 50):
            with self.subTest(spacing=spacing):
                values = [sample.miles for sample in plan_road.checkpoints(spacing)]
                self.assertEqual(values, list(range(0, 51, spacing)))

    def test_ranking_prefers_fewer_severe_miles_and_excludes_no_travel(self):
        def lookup(point, _):
            lon, _ = point
            wind = 55 if lon < -120.5 else 45 if lon < -119.5 else 35
            return Weather(wind, 0, 0)

        routes = [road("Closed", -121.0, 2400), road("Quicker", -120.0, 3600), road("Safer", -119.0, 4800)]
        result = build_plan(routes, ORIGIN, DESTINATION, DEPARTURE, 0, 25, mode="live", lookup=lookup)
        self.assertEqual(result["recommendedRouteId"], "route-3")
        self.assertEqual(result["recommendationCriterion"], "severeMi")
        self.assertEqual([r["summary"]["maxRisk"] for r in result["routes"]], ["no_travel", "severe", "high"])

    def test_equal_risk_breaks_ties_on_travel_time(self):
        result = build_plan([road("Slow"), road("Fast", seconds=2100)], ORIGIN, DESTINATION, DEPARTURE,
                            0, 25, mode="live", lookup=lambda *_: Weather(5, 0, 0))
        self.assertEqual(result["recommendedRouteId"], "route-2")
        self.assertEqual(result["recommendationCriterion"], "duration")

    def test_fewer_high_miles_precedes_better_average_risk(self):
        def lookup(point, _):
            longitude = point[0]
            if longitude < -119.5:
                return Weather(35 if longitude < -119.98 else 20, 0, 0)
            return Weather(25, 0, 0)

        result = build_plan([road("Quicker"), road("Fewer high miles", -119, seconds=4200)],
                            ORIGIN, DESTINATION, DEPARTURE, 0, 25, mode="live", lookup=lookup)
        quicker, fewer_high = result["routes"]
        self.assertLess(quicker["summary"]["averageRisk"], fewer_high["summary"]["averageRisk"])
        self.assertEqual(result["recommendedRouteId"], "route-2")
        self.assertEqual(result["recommendationCriterion"], "highMi")

    def test_missing_forecast_never_passes_as_low_risk(self):
        response = build_plan([road()], ORIGIN, DESTINATION, DEPARTURE, 0, 25, mode="live", lookup=lambda *_: None)
        self.assertIsNone(response["recommendedRouteId"])
        self.assertIsNone(response["recommendationCriterion"])
        self.assertEqual(response["routes"][0]["summary"]["unknownMi"], 60)
        self.assertIsNone(response["routes"][0]["summary"]["averageRisk"])
        self.assertTrue(all(frame["points"] == [] for frame in response["forecast"]["frames"]))


class EndpointTests(SimpleTestCase):
    def test_us_region_qualifier_disambiguates_places(self):
        def provider_place(i, state):
            return {"id": i, "name": "Portland", "latitude": 45.52, "longitude": -122.68,
                    "timezone": "America/Los_Angeles", "country_code": "US",
                    "admin1": state, "feature_code": "PPL"}

        with patch("routing.providers.fetch", return_value={
            "results": [provider_place(1, "Maine"), provider_place(2, "Oregon")]
        }) as geocode:
            response = self.client.get("/api/places", {"q": "Portland, OR"})
        search_parameters = geocode.call_args.args[1]
        self.assertEqual(search_parameters["name"], "Portland")
        self.assertEqual(search_parameters["countryCode"], "US")
        self.assertEqual([(p["id"], p["label"]) for p in response.json()["places"]], [("2", "Portland, OR")])

    def test_demo_is_complete_and_changes_when_spacing_changes(self):
        default = self.client.get("/api/demo").json()
        dense = self.client.get("/api/demo?spacingMi=10&weightLb=42000").json()
        self.assertEqual(default["mode"], "demo")
        self.assertEqual(len(default["routes"]), 3)
        self.assertEqual(default["recommendedRouteId"], "route-2")
        self.assertEqual(len(default["forecast"]["frames"]), 49)
        self.assertEqual(default["forecast"]["frames"][-1]["hour"], 48)
        self.assertNotEqual(default["forecast"]["frames"][0]["points"], default["forecast"]["frames"][-1]["points"])
        self.assertGreater(len(dense["routes"][0]["checkpoints"]), len(default["routes"][0]["checkpoints"]))

    def test_invalid_trip_cannot_call_providers(self):
        with patch("routing.views.truck_routes") as fetch:
            response = self.client.post("/api/plan", json.dumps({
                "origin": ORIGIN, "destination": DESTINATION,
                "departure": "2026-12-09T08:00:00",
                "weightLb": 42000, "spacingMi": 25,
            }), content_type="application/json")
        fetch.assert_not_called()
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"]["code"], "invalid_departure")

    def test_live_uses_provider_routes_and_forecast(self):
        departure = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        with patch("routing.views.truck_routes", return_value=[road()]) as routes, patch(
            "routing.planning.live_weather", return_value=lambda *_: Weather(20, 0, 0)
        ) as forecast:
            response = self.client.post("/api/plan", {
                "origin": ORIGIN, "destination": DESTINATION, "departure": departure,
                "weightLb": 42000, "spacingMi": 25,
            }, content_type="application/json")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["mode"], "live")
        self.assertTrue(response.json()["warnings"])  # Only one provider route was feasible.
        routes.assert_called_once_with(ORIGIN, DESTINATION)
        forecast.assert_called_once()
