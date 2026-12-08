from collections import Counter
from datetime import timedelta
from itertools import groupby, pairwise
from math import cos, hypot, radians

from .domain import LEVELS, classify, disturbance, iso
from .providers import live_weather

MILE_KEYS = ("lowMi", "moderateMi", "highMi", "severeMi", "noTravelMi", "unknownMi")
RANK_KEYS = ("severeMi", "highMi", "averageRisk", "duration")


def corridor(roads):
    # A few cross-road samples show incoming weather away from the roadway.
    grid = {}
    for road in roads:
        spacing = max(14, round(road.miles[-1] / 18))
        for sample in road.checkpoints(spacing):
            lon, lat = sample.point
            before = road.at(sample.miles - 2).point
            after = road.at(sample.miles + 2).point
            x_scale = max(.1, cos(radians(lat))) * 69.093
            dx = ((after[0] - before[0] + 180) % 360 - 180) * x_scale
            dy = (after[1] - before[1]) * 69.093
            norm = hypot(dx, dy) or 1
            for offset in (0, -9, 9):
                x = (lon - offset * dy / norm / x_scale + 180) % 360 - 180
                y = lat + offset * dx / norm / 69.093
                cell = (round(x * x_scale / 7), round(y * 69.093 / 7))
                grid.setdefault(cell, (round(x, 4), round(y, 4)))
    return list(grid.values())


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
        risk, reason = classify(weather, weight)
        miles_per_risk[risk] += end - start
        extents.append((risk, start, end))
        lon, lat = (round(coord, 5) for coord in sample.point)
        checkpoints.append({
            "id": f"{route_id}-checkpoint-{i}",
            "lat": lat,
            "lon": lon,
            "distanceMi": round(sample.miles, 3),
            "eta": iso(eta),
            "risk": LEVELS[risk],
            "reason": reason,
            "weather": weather.json() if weather else None,
            **landmark(sample.point, i, len(samples)),
        })
    segments = []
    for risk, entries in groupby(extents, key=lambda extent: extent[0]):
        group = list(entries)
        segments.append({"risk": LEVELS[risk], "geometry": road.section(group[0][1], group[-1][2])})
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
        seconds,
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


def frames(points, departure, lookup, weight):
    result = []
    for hour in range(49):
        moment = departure + timedelta(hours=hour)
        weather_points = []
        for lon, lat in points:
            intensity = disturbance(lookup((lon, lat), moment), weight)
            if intensity is not None:
                weather_points.append((lon, lat, intensity))
        result.append({"hour": hour, "time": iso(moment), "points": weather_points})
    return result


def build_plan(roads, origin, destination, departure, weight, spacing, *, mode, lookup=None, landmark=None):
    samples = [road.checkpoints(spacing) for road in roads]
    heat = corridor(roads)
    if lookup is None:
        through = max(48, max(road.seconds[-1] for road in roads) / 3600)
        lookup = live_weather(
            [sample.point for series in samples for sample in series] + heat,
            departure,
            departure + timedelta(hours=through + 1),
        )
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
    recommendation_id, criterion = None, None
    if len(ranked) == 1:
        recommendation_id, criterion = ranked[0][1], "only"
    elif ranked:
        (best, recommendation_id), (runner_up, _) = ranked[:2]
        criterion = next((label for label, a, b in zip(RANK_KEYS, best, runner_up) if a != b), "tie")
    warnings = []
    if len(routes) < 3:
        warnings.append(f"The routing provider found {len(routes)} distinct truck route{'s' if len(routes) > 1 else ''} "
                        "within the trip limits.")
    heat_frames = frames(heat, departure, lookup, weight)
    if ranked and any(checkpoint["weather"] is None for route in routes for checkpoint in route["checkpoints"]):
        warnings.append("Forecast gaps make affected routes ineligible for recommendation.")
    if any(len(frame["points"]) < len(heat) for frame in heat_frames):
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
        "routes": routes,
        "forecast": {"start": iso(departure), "frames": heat_frames},
        "warnings": warnings,
    }
