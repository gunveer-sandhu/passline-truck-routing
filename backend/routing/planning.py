from collections import Counter
from datetime import timedelta
from itertools import groupby, pairwise

from .domain import LEVELS, classify, iso
from .forecast_grid import corridor
from .providers import live_weather

MILE_KEYS = ("lowMi", "moderateMi", "highMi", "severeMi", "noTravelMi", "unknownMi")
RANK_KEYS = ("severeMi", "highMi", "averageRisk", "duration")
RANK_VALUE_KEYS = ("severeMi", "highMi", "averageRisk", "durationMinutes")


def risk_extents(checkpoints, total):
    midpoints = [(a.miles + b.miles) / 2 for a, b in pairwise(checkpoints)]
    return pairwise([0.0, *midpoints, total])


def analyse_route(road, samples, route_index, departure, weight, lookup, landmark):
    total, seconds = road.miles[-1], road.seconds[-1]
    route_id = f"route-{route_index}"
    extents = []
    checkpoints = []
    miles_per_risk = [0.0] * len(LEVELS)
    for i, (sample, (start, end)) in enumerate(zip(samples, risk_extents(samples, total))):
        eta = departure + timedelta(seconds=sample.seconds)
        weather = lookup(sample.point, eta)
        risk, reason, rule = classify(weather, weight)
        checkpoint_id = f"{route_id}-checkpoint-{i}"
        miles_per_risk[risk] += end - start
        extents.append((risk, start, end, checkpoint_id))
        lon, lat = (round(coord, 5) for coord in sample.point)
        checkpoints.append({
            "id": checkpoint_id,
            "lat": lat,
            "lon": lon,
            "distanceMi": round(sample.miles, 3),
            "startMi": round(start, 3),
            "endMi": round(end, 3),
            "eta": iso(eta),
            "risk": LEVELS[risk],
            "reason": reason,
            **({"rule": rule} if rule else {}),
            "weather": weather.json() if weather else None,
            **landmark(sample.point, i, len(samples)),
        })
    segments = []
    for risk, entries in groupby(extents, key=lambda extent: extent[0]):
        group = list(entries)
        start, end = group[0][1], group[-1][2]
        segments.append({
            "risk": LEVELS[risk],
            "geometry": road.section(start, end),
            "startMi": round(start, 3),
            "endMi": round(end, 3),
            "checkpointIds": [entry[3] for entry in group],
        })
    known = total - miles_per_risk[-1]
    average = sum(i * miles for i, miles in enumerate(miles_per_risk[:-1])) / known if known > 1e-9 else None
    known_risks = [i for i, miles in enumerate(miles_per_risk[:-1]) if miles > 0]
    worst_risk = LEVELS[max(known_risks)] if known_risks else "unknown"
    summary = dict(zip(MILE_KEYS, miles_per_risk))
    available = miles_per_risk[4] == 0 and miles_per_risk[5] == 0
    rank = (
        round(miles_per_risk[3], 8),
        round(miles_per_risk[2], 8),
        round(average, 8) if average is not None else 5,
        round(seconds / 60, 8),
    )
    route = {
        "id": route_id,
        "name": road.name or f"Route {route_index}",
        "distanceMi": round(total, 3),
        "durationMinutes": round(seconds / 60, 2),
        "arrival": iso(departure + timedelta(seconds=seconds)),
        "geometry": [
            point
            for i, segment in enumerate(segments)
            for point in segment["geometry"][0 if i == 0 else 1:]
        ],
        "checkpoints": checkpoints,
        "segments": segments,
        "summary": {
            **summary,
            "averageRisk": round(average, 3) if average is not None else None,
            "maxRisk": worst_risk,
        },
    }
    return route, rank if available else None


def frames(points, start, lookup, *, budget=None):
    result = []
    for hour in range(49):
        if budget:
            budget.remaining()
        moment = start + timedelta(hours=hour)
        values = []
        for point in points:
            weather = lookup(point, moment)
            values.append(None if weather is None else (
                round(weather.wind, 2) if weather.wind is not None else None,
                round(weather.rain, 3) if weather.rain is not None else None,
                round(weather.snow, 3) if weather.snow is not None else None,
            ))
        result.append({"hour": hour, "time": iso(moment), "values": values})
    return result


def build_plan(roads, origin, destination, departure, weight, spacing, *,
               mode, lookup=None, landmark=None, forecast_start=None, budget=None):
    forecast_start = forecast_start or departure
    samples = [road.checkpoints(spacing) for road in roads]
    grid = corridor(roads)
    if lookup is None:
        arrival = departure + timedelta(seconds=max(road.seconds[-1] for road in roads))
        last_forecast = forecast_start + timedelta(hours=48)
        lookup = live_weather(
            [sample.point for series in samples for sample in series] + list(grid.points),
            min(departure, forecast_start),
            max(arrival, last_forecast) + timedelta(hours=1),
            budget=budget,
        )
    if budget:
        budget.stage("ranking")
    if landmark is None:
        def landmark(_point, index, count):
            if index in (0, count - 1):
                return {"label": (origin if index == 0 else destination)["label"]}
            return {}
    analysed = [
        analyse_route(road, series, i, departure, weight, lookup, landmark)
        for i, (road, series) in enumerate(zip(roads, samples), start=1)
    ]
    routes = [route for route, _ in analysed]
    names = Counter(route["name"] for route in routes)
    for i, route in enumerate(routes, start=1):
        if names[route["name"]] > 1:
            route["name"] += f" ({i})"
    ranked = sorted((rank, route["id"]) for route, rank in analysed if rank is not None)
    recommendation_id, compared_route_id, criterion = None, None, None
    if len(ranked) == 1:
        recommendation_id, criterion = ranked[0][1], "only"
    elif ranked:
        (best, recommendation_id), (runner_up, compared_route_id) = ranked[:2]
        criterion = next((label for label, a, b in zip(RANK_KEYS, best, runner_up) if a != b), "tie")
    warnings = []
    if len(routes) < 3:
        warnings.append(f"The routing provider found {len(routes)} distinct truck route{'s' if len(routes) > 1 else ''} "
                        "within the trip limits.")
    heat_frames = frames(grid.points, forecast_start, lookup, budget=budget)
    if ranked and any(checkpoint["risk"] == "unknown" for route in routes for checkpoint in route["checkpoints"]):
        warnings.append("Forecast gaps make affected routes ineligible for recommendation.")
    if mode == "live" and all(cp["weather"] is None for route in routes for cp in route["checkpoints"]):
        warnings.append("Weather is unavailable at the route checkpoints. Compare again to retry the forecast.")
    elif any(value is None or None in value for frame in heat_frames for value in frame["values"]):
        warnings.append("The corridor heatmap has forecast gaps.")
    return {
        "mode": mode,
        "origin": origin,
        "destination": destination,
        "departure": iso(departure),
        "weightLb": weight,
        "spacingMi": spacing,
        "recommendedRouteId": recommendation_id,
        "recommendationCriterion": criterion,
        "ranking": {
            "eligibleRouteIds": [route_id for _, route_id in ranked],
            "comparedRouteId": compared_route_id,
            "values": {route_id: dict(zip(RANK_VALUE_KEYS, rank)) for rank, route_id in ranked},
        },
        "routes": routes,
        "forecast": {"start": iso(forecast_start), "grid": grid.json(), "frames": heat_frames},
        "warnings": warnings,
    }
