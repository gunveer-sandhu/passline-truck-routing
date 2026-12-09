import json
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.test import SimpleTestCase

from .demo import DESTINATION, ORIGIN
from .domain import MI_TO_M, Weather, classify
from .forecast_grid import MAX_GRID_POINTS, corridor
from .geometry import Road, covers_same_corridor
from .planning import build_plan
from .providers import HourlyWeather, fetch_weather_batch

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
        self.assertEqual(series.at(DEPARTURE + timedelta(hours=1)), Weather(40, 1, None))

    def test_rain_conversion_keeps_exact_thresholds(self):
        cases = [(0.01, 2.53, .10, 1), (25.1, .3, 1.00, 3), (25.1, .31, 1.0004, 4)]
        for rain, showers, displayed, level in cases:
            with self.subTest(rain=rain, showers=showers):
                series = HourlyWeather(int(DEPARTURE.timestamp()), [0, 0], [0, rain], [0, showers], [0, 0])
                weather = series.at(DEPARTURE)
                self.assertEqual(classify(weather, 0).level, level)
                self.assertEqual(weather.json()["rainInHr"], displayed)

    def test_partial_evidence_only_supports_the_decisive_no_travel_tier(self):
        severe_wind = classify(Weather(52.5, None, None), 30_000)
        self.assertEqual(severe_wind.level, 5)
        self.assertIn("missing for rain, snow", severe_wind.reason)
        no_travel = classify(Weather(52.5, None, None), 30_001)
        self.assertEqual(no_travel.level, 4)
        self.assertEqual(no_travel.rule, "45–<55 mph wind with payload above 30,000 lb")
        self.assertEqual(classify(Weather(None, 1.003, None), 0).level, 4)

    def test_display_numbers_stay_on_correct_side_of_cutoffs(self):
        just_below = Weather(44.99, .2499, 2.9999)
        just_above = Weather(45, 1.0001, 3.0001)
        self.assertEqual(just_below.json()["windMph"], 44.99)
        self.assertEqual(just_below.json()["rainInHr"], .2499)
        self.assertEqual(just_above.json()["rainInHr"], 1.0001)
        self.assertEqual(just_above.json()["snowInHr"], 3.0001)
        self.assertIn("44.99 mph", classify(just_below, 40001).reason)

    def test_provider_preserves_independent_readings_when_a_series_is_absent(self):
        start = int(DEPARTURE.timestamp())
        hourly = {"time": [start, start + 3600], "wind_speed_10m": [55, 55], "rain": [0, 0], "showers": [0, 0]}
        location = (-120, 47)
        with patch("routing.providers.fetch", return_value={"hourly": hourly}):
            batch = fetch_weather_batch([location], "2026-12-09", "2026-12-09")
        self.assertEqual(batch[location].at(DEPARTURE), Weather(55, 0, None))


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
        self.assertEqual((route["checkpoints"][-1]["startMi"], route["checkpoints"][-1]["endMi"]), (55, 60))
        blocked = route["segments"][-1]
        self.assertEqual((blocked["startMi"], blocked["endMi"]), (55, 60))
        self.assertEqual(blocked["checkpointIds"], [route["checkpoints"][-1]["id"]])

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
        self.assertEqual(result["ranking"], {
            "eligibleRouteIds": ["route-3", "route-2"],
            "comparedRouteId": "route-2",
            "values": {
                "route-3": {"severeMi": 0, "highMi": 60, "averageRisk": 2, "durationMinutes": 80},
                "route-2": {"severeMi": 60, "highMi": 0, "averageRisk": 3, "durationMinutes": 60},
            },
        })

    def test_equal_risk_breaks_ties_on_travel_time(self):
        result = build_plan([road("Slow"), road("Fast", seconds=2100)], ORIGIN, DESTINATION, DEPARTURE,
                            0, 25, mode="live", lookup=lambda *_: Weather(5, 0, 0))
        self.assertEqual(result["recommendedRouteId"], "route-2")
        self.assertEqual(result["recommendationCriterion"], "duration")
        self.assertEqual(result["ranking"]["values"]["route-2"]["durationMinutes"], 35)
        self.assertEqual(result["ranking"]["values"]["route-1"]["durationMinutes"], 60)

    def test_equal_severe_and_high_miles_use_weighted_average_before_time(self):
        roads = [road("Fast", seconds=2100), road("Lower average", -119, seconds=4200)]
        plan = build_plan(roads, ORIGIN, DESTINATION, DEPARTURE, 0, 25, mode="live",
                          lookup=lambda point, _: Weather(25 if point[0] < -119.5 else 5, 0, 0))
        self.assertEqual(plan["recommendationCriterion"], "averageRisk")
        self.assertEqual(plan["ranking"]["eligibleRouteIds"], ["route-2", "route-1"])
        self.assertEqual(plan["ranking"]["values"]["route-1"]["averageRisk"], 1)
        self.assertEqual(plan["ranking"]["values"]["route-2"]["averageRisk"], 0)

    def test_exact_ties_keep_provider_order_with_same_comparison_values(self):
        plan = build_plan([road("First"), road("Second")], ORIGIN, DESTINATION, DEPARTURE,
                          0, 25, mode="live", lookup=lambda *_: Weather(5, 0, 0))
        self.assertEqual(plan["recommendationCriterion"], "tie")
        self.assertEqual(plan["recommendedRouteId"], "route-1")
        self.assertEqual(plan["ranking"]["comparedRouteId"], "route-2")
        self.assertEqual(plan["ranking"]["values"]["route-1"], plan["ranking"]["values"]["route-2"])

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
        self.assertEqual(response["ranking"], {"eligibleRouteIds": [], "comparedRouteId": None, "values": {}})
        self.assertEqual(response["routes"][0]["summary"]["unknownMi"], 60)
        self.assertIsNone(response["routes"][0]["summary"]["averageRisk"])
        cells = response["forecast"]["grid"]["active"]
        self.assertTrue(cells)
        self.assertTrue(all(frame["values"] == [None] * len(cells) for frame in response["forecast"]["frames"]))

    def test_uniform_wind_and_regular_grid_are_independent_of_overlap_and_load(self):
        def complete_forecast(*_):
            return Weather(52.5, .12, .41)

        route = road()
        one = build_plan([route], ORIGIN, DESTINATION, DEPARTURE, 30000, 25, mode="live", lookup=complete_forecast)
        two = build_plan([route, route], ORIGIN, DESTINATION, DEPARTURE, 30001, 25, mode="live",
                         lookup=complete_forecast)
        self.assertEqual(one["forecast"], two["forecast"])
        active = one["forecast"]["grid"]["active"]
        self.assertEqual(active, tuple(sorted(set(active))))
        self.assertGreater(len(active), 0)
        self.assertLessEqual(len(active), MAX_GRID_POINTS)
        self.assertEqual(one["forecast"]["frames"][16]["values"], [(52.5, .12, .41)] * len(active))
        self.assertEqual(one["routes"][0]["summary"]["maxRisk"], "severe")
        self.assertEqual(two["routes"][0]["summary"]["maxRisk"], "no_travel")

    def test_corridor_grid_wraps_a_short_dateline_crossing(self):
        length_m = 55 * MI_TO_M
        dateline = Road.from_steps("Dateline", [([(179.5, 47), (-179.5, 47)], length_m, 4000)], length_m, 4000)
        grid = corridor([dateline])
        west, south, east, north = grid.bounds
        self.assertLess(east - west, 2)
        self.assertGreater(north, south)
        self.assertTrue(any(lon > 179 for lon, _ in grid.points))
        self.assertTrue(any(lon < -179 for lon, _ in grid.points))

    def test_short_distinct_bypass_survives_corridor_deduplication(self):
        length_m = 300 * MI_TO_M

        def make_road(points):
            return Road.from_steps("Corridor", [(points, length_m, 18_000)], length_m, 18_000)

        origin, destination = (-124, 47), (-119.65, 47)
        direct = make_road([origin, destination])
        same = make_road([origin, (-121.9, 47.001), (-121.75, 47.001), destination])
        bypass = make_road([origin, (-122, 47), (-121.9, 47.04), (-121.75, 47.04), (-121.65, 47), destination])
        self.assertTrue(covers_same_corridor(same, direct))
        self.assertFalse(covers_same_corridor(bypass, direct))


class EndpointTests(SimpleTestCase):
    def test_us_region_qualifier_disambiguates_places(self):
        def provider_place(i, state):
            return {"id": i, "name": "Portland", "latitude": 45.52, "longitude": -122.68,
                    "timezone": "America/Los_Angeles", "country_code": "US",
                    "admin1": state, "feature_code": "PPL"}

        for query in ("Portland, OR", "Portland or"):
            with self.subTest(query=query), patch("routing.providers.fetch", return_value={
                "results": [provider_place(1, "Maine"), provider_place(2, "Oregon")]
            }) as geocode:
                response = self.client.get("/api/places", {"q": query})
                search_parameters = geocode.call_args.args[1]
                self.assertEqual(search_parameters["name"], "Portland")
                self.assertEqual(search_parameters["countryCode"], "US")
                self.assertEqual([(p["id"], p["label"]) for p in response.json()["places"]], [("2", "Portland, OR")])

    def test_bare_city_and_zip_searches_only_return_us_matches(self):
        washington = {"id": 1, "name": "Vancouver", "latitude": 45.63, "longitude": -122.67,
                      "country_code": "US", "admin1": "Washington", "feature_code": "PPL", "postcodes": ["98660"]}
        canada = {**washington, "id": 2, "latitude": 49.28, "longitude": -123.12,
                  "country_code": "CA", "admin1": "British Columbia"}
        for query in ("Vancouver", "98660"):
            with self.subTest(query=query), patch("routing.providers.fetch", return_value={"results": [canada, washington]}) as geocode:
                response = self.client.get("/api/places", {"q": query})
                search_parameters = geocode.call_args.args[1]
                self.assertEqual((search_parameters["name"], search_parameters["countryCode"]), (query, "US"))
                self.assertEqual([place["label"] for place in response.json()["places"]], ["Vancouver, WA"])

    def test_demo_is_complete_and_changes_when_spacing_changes(self):
        default = self.client.get("/api/demo").json()
        dense = self.client.get("/api/demo?spacingMi=10&weightLb=42000").json()
        self.assertEqual(default["mode"], "demo")
        self.assertEqual(len(default["routes"]), 3)
        self.assertEqual(default["recommendedRouteId"], "route-2")
        self.assertEqual(len(default["forecast"]["frames"]), 49)
        self.assertEqual(default["forecast"]["frames"][-1]["hour"], 48)
        self.assertNotEqual(default["forecast"]["frames"][0]["values"], default["forecast"]["frames"][-1]["values"])
        self.assertEqual(default["forecast"], dense["forecast"])
        self.assertGreater(len(dense["routes"][0]["checkpoints"]), len(default["routes"][0]["checkpoints"]))

    def test_demo_replays_identical_weather_across_payload_and_departure_changes(self):
        low = self.client.get("/api/demo?weightLb=30000").json()
        high = self.client.get("/api/demo?weightLb=30001").json()
        shifted = self.client.get("/api/demo?departureOffsetHours=12").json()
        cp_low, cp_high = (
            next(cp for cp in plan["routes"][0]["checkpoints"] if cp["distanceMi"] == 175)
            for plan in (low, high)
        )
        self.assertEqual(cp_low["weather"], cp_high["weather"])
        self.assertEqual(cp_low["weather"]["windMph"], 52.5)
        self.assertEqual(cp_low["eta"], "2026-01-22T18:55:18Z")
        self.assertEqual(cp_low["eta"], cp_high["eta"])
        self.assertEqual((cp_low["risk"], cp_high["risk"]), ("severe", "no_travel"))
        self.assertEqual((cp_high["startMi"], cp_high["endMi"]), (162.5, 187.5))
        self.assertEqual(low["routes"][0]["summary"]["noTravelMi"], 0)
        self.assertEqual(high["routes"][0]["summary"]["noTravelMi"], 25)
        self.assertEqual(low["recommendedRouteId"], high["recommendedRouteId"])
        self.assertEqual(low["forecast"], high["forecast"])
        self.assertEqual(high["forecast"], shifted["forecast"])
        self.assertEqual(shifted["departure"], "2026-01-23T04:00:00Z")
        self.assertEqual(shifted["sample"], {"scenario": "washington", "departureOffsetHours": 12})
        self.assertEqual(shifted["recommendedRouteId"], "route-3")
        self.assertEqual(shifted["recommendationCriterion"], "severeMi")
        self.assertEqual([r["summary"]["severeMi"] for r in shifted["routes"]], [50, 25, 0])
        self.assertEqual(shifted["routes"][2]["summary"]["highMi"], 50)

    def test_no_safe_route_keeps_each_distinct_cause_and_all_alternatives(self):
        for spacing in (10, 25, 50):
            with self.subTest(spacing=spacing):
                plan = self.client.get("/api/demo", {"scenario": "no-safe-route", "spacingMi": spacing}).json()
                self.assertIsNone(plan["recommendedRouteId"])
                self.assertEqual(len(plan["routes"]), 3)
                a, b, c = plan["routes"]
                self.assertGreater(a["summary"]["noTravelMi"], 0)
                self.assertGreater(b["summary"]["noTravelMi"], 0)
                self.assertGreater(c["summary"]["unknownMi"], 0)
                self.assertTrue(any("wind at any payload" in cp.get("rule", "") for cp in a["checkpoints"]))
                self.assertTrue(any(cp.get("rule") == ">1.00 in/h rain" for cp in b["checkpoints"]))
                self.assertTrue(any(cp["weather"] and cp["weather"]["snowInHr"] is None for cp in c["checkpoints"]))

    def test_mountain_snow_makes_both_i90_routes_ineligible_at_snoqualmie_pass(self):
        for spacing in (10, 25, 50):
            with self.subTest(spacing=spacing):
                plan = self.client.get("/api/demo", {"scenario": "mountain-snow", "spacingMi": spacing}).json()
                self.assertEqual(plan["recommendedRouteId"], "route-3")
                self.assertEqual(plan["ranking"]["eligibleRouteIds"], ["route-3"])
                self.assertEqual(len(plan["forecast"]["frames"]), 49)
                for route in plan["routes"][:2]:
                    checkpoint = next(point for point in route["checkpoints"] if point["distanceMi"] == 50)
                    self.assertEqual(checkpoint["label"], "Snoqualmie Pass")
                    self.assertEqual(checkpoint["risk"], "no_travel")
                    self.assertEqual(checkpoint["rule"], ">3.0 in/h snow")
                    self.assertGreater(checkpoint["weather"]["snowInHr"], 3)

    def test_passing_rain_changes_the_recommendation_after_the_storm_clears(self):
        for spacing in (10, 25, 50):
            with self.subTest(spacing=spacing):
                options = {"scenario": "passing-rain", "spacingMi": spacing}
                morning = self.client.get("/api/demo", options).json()
                evening = self.client.get("/api/demo", {**options, "departureOffsetHours": 12}).json()
                self.assertEqual(morning["recommendedRouteId"], "route-2")
                self.assertEqual(evening["recommendedRouteId"], "route-1")
                self.assertTrue(any(point.get("rule") == "0.50–1.00 in/h rain"
                                    for point in morning["routes"][0]["checkpoints"]))
                self.assertTrue(all(point["risk"] == "low" for point in evening["routes"][0]["checkpoints"]))
                self.assertEqual(morning["forecast"], evening["forecast"])

    def test_demo_rejects_unsupported_scenarios_and_departures(self):
        for query in ("scenario=unknown", "departureOffsetHours=1"):
            self.assertEqual(self.client.get("/api/demo?" + query).status_code, 400)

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
        self.assertEqual(routes.call_args.args, (ORIGIN, DESTINATION))
        self.assertIs(forecast.call_args.kwargs["budget"], routes.call_args.kwargs["budget"])
        forecast.assert_called_once()
