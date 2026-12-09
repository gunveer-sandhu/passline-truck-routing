from datetime import datetime, timedelta, timezone
from threading import Event
from time import monotonic, sleep
from unittest.mock import patch

from django.test import SimpleTestCase

from .demo import DESTINATION, ORIGIN
from .domain import PlanError, Weather
from .jobs import PlanBudget, PlanJobs
from .providers import ProviderError, fetch
from .tests import road


class LivePlanTests(SimpleTestCase):
    def setUp(self):
        self.planner = PlanJobs(capacity=1)
        self.addCleanup(self.planner.executor.shutdown)
        patcher = patch("routing.views.planner", self.planner)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.trip = {
            "origin": ORIGIN,
            "destination": DESTINATION,
            "departure": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
            "weightLb": 42000,
            "spacingMi": 25,
        }

    def start(self, trip=None, url="/api/plans"):
        return self.client.post(url, self.trip if trip is None else trip, content_type="application/json")

    def pending(self, response):
        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.json()["status"], "routing")
        self.assertEqual(response["Cache-Control"], "no-store")
        self.assertEqual(response["Location"], f"/api/plans/{response.json()['id']}")
        return response["Location"]

    def wait_for(self, url, status):
        deadline = monotonic() + 3
        while monotonic() < deadline:
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200)
            state = response.json()
            if state["status"] == status:
                return state
            if state["status"] in ("complete", "failed", "cancelled"):
                self.fail(f"Expected {status}, received {state['status']}: {state.get('error')}")
            sleep(.01)
        self.fail(f"Live plan did not reach {status}")

    def test_async_stages_and_result_with_fewer_verified_alternatives(self):
        release_route, release_weather, release_ranking = Event(), Event(), Event()
        for event in (release_route, release_weather, release_ranking):
            self.addCleanup(event.set)

        def slow_route(*_, **kwargs):
            kwargs["budget"].wait(.01)  # Confirms the same real budget is passed to providers.
            release_route.wait(3)
            return [road()]

        def slow_weather(*_, **__):
            release_weather.wait(3)

            def lookup(*_):
                release_ranking.wait(3)
                return Weather(20, 0, 0)

            return lookup

        with patch("routing.views.truck_routes", side_effect=slow_route), patch(
            "routing.planning.live_weather", side_effect=slow_weather
        ):
            url = self.pending(self.start())
            self.assertEqual(self.client.get(url).json()["status"], "routing")
            release_route.set()
            self.wait_for(url, "weather")
            release_weather.set()
            self.wait_for(url, "ranking")
            release_ranking.set()
            result = self.wait_for(url, "complete")["plan"]
        self.assertEqual(result["recommendedRouteId"], "route-1")
        self.assertEqual(result["ranking"]["eligibleRouteIds"], ["route-1"])
        self.assertIsNone(result["ranking"]["comparedRouteId"])
        self.assertIn("1 distinct truck route", result["warnings"][0])
        self.assertEqual([frame["hour"] for frame in result["forecast"]["frames"]], list(range(49)))
        self.assertEqual(self.client.delete(url).json()["status"], "complete")

    def test_cancellation_keeps_capacity_bounded_and_skips_weather(self):
        started, release = Event(), Event()
        self.addCleanup(release.set)

        def blocked_routes(*_, **kwargs):
            started.set()
            release.wait(3)
            kwargs["budget"].remaining()
            return [road()]

        with patch("routing.views.truck_routes", side_effect=blocked_routes), patch(
            "routing.planning.live_weather"
        ) as weather:
            url = self.pending(self.start())
            self.assertTrue(started.wait(3))
            self.assertEqual(self.client.delete(url).json()["status"], "cancelled")
            self.assertEqual(self.client.delete(url).json()["status"], "cancelled")
            for endpoint in ("/api/plans", "/api/plan"):
                busy = self.start(url=endpoint)
                self.assertEqual(busy.status_code, 503)
                self.assertEqual(busy["Retry-After"], "3")
                self.assertEqual(busy.json()["error"]["code"], "planner_busy")
            release.set()
            self.planner.executor.submit(lambda: None).result(timeout=3)
            self.assertEqual(self.client.get(url).json()["status"], "cancelled")
            weather.assert_not_called()

    def test_deadline_returns_terminal_failure_even_before_worker_unwinds(self):
        release = Event()
        self.addCleanup(release.set)

        def pending_work(*_):
            release.wait(3)
            return {"stale": True}

        with patch("routing.views.live_plan", side_effect=pending_work):
            url = self.pending(self.start())
            self.planner.jobs[url.rsplit("/", 1)[-1]].budget.deadline = monotonic() - 1
            state = self.client.get(url).json()
            self.assertEqual(state["status"], "failed")
            self.assertEqual(state["error"]["code"], "plan_timeout")
            release.set()
            self.planner.executor.submit(lambda: None).result(timeout=3)
            self.assertEqual(self.client.get(url).json(), state)

    def test_routing_outage_then_weather_outage_then_success(self):
        with patch("routing.providers.valhalla_routes", side_effect=[
            ProviderError(503),
            [road()], ProviderError(503),
            [road()], ProviderError(503),
        ]), patch("routing.providers.fetch", side_effect=ProviderError(503)):
            url = self.pending(self.start())
            self.assertEqual(self.wait_for(url, "failed")["error"]["code"], "routes_unavailable")
            self.planner.executor.submit(lambda: None).result(timeout=3)
            url = self.pending(self.start())
            unavailable = self.wait_for(url, "complete")["plan"]
            self.assertIsNone(unavailable["recommendedRouteId"])
            self.assertTrue(all(item["risk"] == "unknown" for item in unavailable["routes"][0]["checkpoints"]))
            self.assertTrue(any("Weather is unavailable" in warning for warning in unavailable["warnings"]))
            self.planner.executor.submit(lambda: None).result(timeout=3)
            with patch("routing.planning.live_weather", return_value=lambda *_: Weather(15, 0, 0)):
                url = self.pending(self.start())
                self.assertEqual(self.wait_for(url, "complete")["plan"]["recommendedRouteId"], "route-1")

    def test_invalid_request_and_missing_or_expired_job(self):
        with patch("routing.views.live_plan") as work:
            self.assertEqual(self.start({}).status_code, 400)
            work.assert_not_called()
            work.return_value = {"mode": "live"}
            url = self.pending(self.start())
            self.wait_for(url, "complete")
            self.planner.jobs[url.rsplit("/", 1)[-1]].expires = monotonic() - 1
            for method in (self.client.get, self.client.delete):
                response = method(url)
                self.assertEqual(response.status_code, 404)
                self.assertEqual(response.json()["error"]["code"], "plan_not_found")

    def test_result_store_evicts_old_jobs_at_capacity(self):
        with patch("routing.views.live_plan", return_value={"mode": "live"}), patch(
            "routing.jobs.MAX_PLAN_RESULTS", 2
        ):
            urls = []
            for _ in range(3):
                url = self.pending(self.start())
                self.wait_for(url, "complete")
                self.planner.executor.submit(lambda: None).result(timeout=3)
                urls.append(url)
            self.assertEqual(self.client.get(urls[0]).status_code, 404)
            self.assertEqual(self.client.get(urls[-1]).json()["status"], "complete")

    def test_malformed_route_response_is_a_retryable_provider_failure(self):
        with patch("routing.providers.fetch", return_value={"routes": None}):
            url = self.pending(self.start())
            self.assertEqual(self.wait_for(url, "failed")["error"]["code"], "routes_unavailable")

    def test_budget_blocks_additional_provider_requests_after_cancellation(self):
        budget = PlanBudget()
        budget.cancelled.set()
        with patch("routing.providers.urlopen") as request:
            with self.assertRaises(PlanError) as cancelled:
                fetch("https://example.com/forecast", {}, 0, budget=budget)
            self.assertEqual(cancelled.exception.code, "plan_cancelled")
            request.assert_not_called()
