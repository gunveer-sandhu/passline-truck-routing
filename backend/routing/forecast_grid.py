from dataclasses import dataclass
from math import asinh, atan, ceil, cos, degrees, floor, radians, sinh, sqrt, tan

from .domain import MI_TO_M, Point

MERCATOR_RADIUS = 6_378_137
MAX_GRID_POINTS = 160
MAX_GRID_AXIS = 96


@dataclass(frozen=True)
class ForecastGrid:
    bounds: tuple[float, float, float, float]
    columns: int
    rows: int
    active: tuple[int, ...]
    points: tuple[Point, ...]

    def json(self):
        return {
            "bounds": self.bounds,
            "columns": self.columns,
            "rows": self.rows,
            "active": self.active,
        }


def mercator(point, reference_lon):
    longitude, latitude = point
    unwrapped = reference_lon + (longitude - reference_lon + 180) % 360 - 180
    return (
        MERCATOR_RADIUS * radians(unwrapped),
        MERCATOR_RADIUS * asinh(tan(radians(max(-85, min(85, latitude))))),
    )


def latitude_at(y):
    return degrees(atan(sinh(y / MERCATOR_RADIUS)))


def corridor(roads):
    longest = max(road.miles[-1] for road in roads)
    reference_lon = roads[0].points[0][0]
    projected = [
        mercator(sample.point, reference_lon)
        for road in roads
        for sample in road.checkpoints(max(2, ceil(road.miles[-1] / 250)))
    ]
    xs, ys = zip(*projected)
    scale = cos(radians(latitude_at((min(ys) + max(ys)) / 2)))
    radius = min(32, max(14, longest * .09)) * MI_TO_M / scale
    west, east = min(xs) - radius, max(xs) + radius
    south, north = min(ys) - radius, max(ys) + radius
    step = max(9 * MI_TO_M / scale, max(east - west, north - south) / MAX_GRID_AXIS)
    radius_sq = radius * radius

    # One lattice for the whole corridor keeps equally strong weather equally visible across route overlaps.
    while True:
        columns, rows = ceil((east - west) / step), ceil((north - south) / step)
        active = set()
        for x, y in projected:
            left, right = floor((x - radius - west) / step), floor((x + radius - west) / step)
            top, bottom = floor((north - y - radius) / step), floor((north - y + radius) / step)
            for row in range(max(0, top), min(rows, bottom + 1)):
                dy = north - (row + .5) * step - y
                for column in range(max(0, left), min(columns, right + 1)):
                    dx = west + (column + .5) * step - x
                    if dx * dx + dy * dy <= radius_sq:
                        active.add(row * columns + column)
        if len(active) <= MAX_GRID_POINTS:
            break
        step *= max(1.12, sqrt(len(active) / MAX_GRID_POINTS))

    indices = tuple(sorted(active))
    points = []
    for index in indices:
        row, column = divmod(index, columns)
        longitude = degrees((west + (column + .5) * step) / MERCATOR_RADIUS)
        latitude = latitude_at(north - (row + .5) * step)
        points.append(((longitude + 180) % 360 - 180, latitude))
    bounds = (
        degrees(west / MERCATOR_RADIUS),
        latitude_at(north - rows * step),
        degrees((west + columns * step) / MERCATOR_RADIUS),
        latitude_at(north),
    )
    return ForecastGrid(bounds, columns, rows, indices, tuple(points))
