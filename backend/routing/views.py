import json

from django.conf import settings
from django.core.exceptions import RequestDataTooBig
from django.http import FileResponse, HttpResponse, JsonResponse
from django.views.decorators.http import require_GET, require_POST, require_safe

from .demo import DEPARTURE_OFFSETS, SCENARIOS, build_demo
from .domain import MAX_ROUTE_MI, MI_TO_M, PlanError, geodesic, place, trip_departure, trip_preferences
from .planning import build_plan
from .providers import search_places, truck_routes


def error_response(error):
    return JsonResponse({"error": {"code": error.code, "message": str(error)}}, status=error.status)


@require_safe
def index(_request):
    try:
        response = FileResponse((settings.FRONTEND_DIST / "index.html").open("rb"), content_type="text/html")
        response["Cache-Control"] = "no-cache"
        return response
    except FileNotFoundError:
        return HttpResponse("The frontend is served by Vite during development.", status=404)


@require_safe
def health(_request):
    return JsonResponse({"status": "ok"})


@require_GET
def places(request):
    query = request.GET.get("q", "").strip()
    if len(query) < 2:
        return JsonResponse({"places": []})
    if len(query) > 120:
        return error_response(PlanError("invalid_search", "Search by city or postal code (120 characters maximum)."))
    try:
        return JsonResponse({"places": search_places(query)})
    except PlanError as exc:
        return error_response(exc)


@require_GET
def demo(request):
    scenario = request.GET.get("scenario", "washington")
    try:
        weight = float(request.GET.get("weightLb", "42000"))
        spacing = int(request.GET.get("spacingMi", "25"))
        departure_offset_hours = int(request.GET.get("departureOffsetHours", "0"))
        if scenario not in SCENARIOS or departure_offset_hours not in DEPARTURE_OFFSETS:
            raise ValueError()
    except ValueError:
        return error_response(PlanError("invalid_demo_parameters", "Choose valid sample settings."))
    try:
        return JsonResponse(build_demo(*trip_preferences(weight, spacing), departure_offset_hours, scenario))
    except PlanError as exc:
        return error_response(exc)


@require_POST
def plan(request):
    if request.content_type != "application/json":
        return error_response(PlanError("invalid_content_type", "Send the trip as JSON.", 415))
    try:
        body = json.loads(request.body)
    except (ValueError, UnicodeError, RecursionError):
        return error_response(PlanError("invalid_json", "The trip could not be read. Check the trip details."))
    except RequestDataTooBig:
        return error_response(PlanError("request_too_large", "The trip request is too large.", 413))
    if not isinstance(body, dict):
        return error_response(PlanError("invalid_trip", "The trip must include an origin and destination."))
    try:
        origin, destination = place(body.get("origin"), "origin"), place(body.get("destination"), "destination")
        distance = geodesic((origin["lon"], origin["lat"]), (destination["lon"], destination["lat"]))
        if distance < 200:
            raise PlanError("same_place", "Choose two different locations.")
        if distance > MAX_ROUTE_MI * MI_TO_M:
            raise PlanError("trip_too_long", f"Choose a trip of up to {MAX_ROUTE_MI:,} routed miles.", 422)
        departure = trip_departure(body.get("departure"))
        weight, spacing = trip_preferences(body.get("weightLb"), body.get("spacingMi"))
        roads = truck_routes(origin, destination)
        return JsonResponse(build_plan(roads, origin, destination, departure, weight, spacing, mode="live"))
    except PlanError as exc:
        return error_response(exc)
