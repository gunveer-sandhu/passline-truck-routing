from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from itertools import accumulate, pairwise
from math import cos, radians

from .domain import MI_TO_M, Point, geodesic


@dataclass(frozen=True)
class Position:
    point: Point
    miles: float
    seconds: float


@dataclass(frozen=True)
class Road:
    name: str
    points: tuple[Point, ...]
    miles: tuple[float, ...]
    seconds: tuple[float, ...]

    @classmethod
    def from_steps(cls, name, segments, distance_m, duration_s):
        points, lengths, times = [], [0.0], [0.0]
        for geometry, distance, duration in segments:
            vertices = [tuple(point) for point in geometry]
            edges = [geodesic(a, b) for a, b in pairwise(vertices)]
            length = sum(edges)
            if length == 0:
                continue
            if not points:
                points.append(vertices[0])
            elif points[-1] != vertices[0]:
                lengths.append(geodesic(points[-1], vertices[0]))
                times.append(0.0)
                points.append(vertices[0])
            for point, edge in zip(vertices[1:], edges):
                if edge:
                    points.append(point)
                    lengths.append(distance * edge / length)
                    times.append(duration * edge / length)
        if len(points) < 2 or sum(lengths) <= 0 or sum(times) <= 0 or distance_m <= 0 or duration_s <= 0:
            raise ValueError("Empty route geometry or timing")
        distance_scale = distance_m / (sum(lengths) * MI_TO_M)
        time_scale = duration_s / sum(times)
        distances = [x * distance_scale for x in accumulate(lengths)]
        seconds = [x * time_scale for x in accumulate(times)]
        distances[-1], seconds[-1] = distance_m / MI_TO_M, duration_s
        return cls(name, tuple(points), tuple(distances), tuple(seconds))

    def at(self, miles):
        if miles <= 0:
            return Position(self.points[0], 0.0, 0.0)
        if miles >= self.miles[-1]:
            return Position(self.points[-1], self.miles[-1], self.seconds[-1])
        right = bisect_right(self.miles, miles)
        left = right - 1
        ratio = (miles - self.miles[left]) / (self.miles[right] - self.miles[left])
        a, b = self.points[left], self.points[right]
        delta_lon = (b[0] - a[0] + 180) % 360 - 180
        lon = (a[0] + ratio * delta_lon + 180) % 360 - 180
        lat = a[1] + ratio * (b[1] - a[1])
        seconds = self.seconds[left] + ratio * (self.seconds[right] - self.seconds[left])
        return Position((lon, lat), miles, seconds)

    def checkpoints(self, spacing):
        total = self.miles[-1]
        result = [self.at(mile) for mile in range(0, int(total) + 1, spacing) if mile < total]
        return result + [self.at(total)]

    def section(self, start, end):
        left, right = bisect_right(self.miles, start), bisect_left(self.miles, end)
        return simplify([self.at(start).point, *self.points[left:right], self.at(end).point])


def simplify(points, tolerance=.00018):
    return [tuple(round(value, 5) for value in points[i]) for i in retained_vertices(points, tolerance)]


def retained_vertices(points, tolerance):
    # Preserve the endpoints of each risk section while dropping redundant road vertices.
    first, last = 0, len(points) - 1
    keep = {first, last}
    spans = [(first, last)]
    while spans:
        first, last = spans.pop()
        ax, ay = points[first]
        bx, by = points[last]
        dx, dy = bx - ax, by - ay
        length_sq = dx * dx + dy * dy
        farthest, split = tolerance**2, None
        for i in range(first + 1, last):
            px, py = points[i]
            x, y = px - ax, py - ay
            fraction = min(1, max(0, (x * dx + y * dy) / length_sq)) if length_sq else 0
            error = (x - fraction * dx) ** 2 + (y - fraction * dy) ** 2
            if error > farthest:
                farthest, split = error, i
        if split is not None:
            keep.add(split)
            spans.extend(((first, split), (split, last)))
    return sorted(keep)


def covers_same_corridor(candidate, existing):
    shorter_distance_m = min(candidate.miles[-1], existing.miles[-1]) * MI_TO_M
    tolerance_m = min(2000, max(160, shorter_distance_m * .02))
    # About 60 points per route keeps matching cheap on long itineraries.
    def trace(road):
        return [road.at(road.miles[-1] * i / 60).point for i in range(61)]

    refs = trace(existing)
    footprint = trace(candidate)
    # Resampling common geometry on a detour shifts positions. Compare to short
    # lines between the existing route's samples, rather than the samples alone.
    for a, b in ((footprint, refs), (refs, footprint)):
        nearby = sum(any(segment_distance(point, start, end) <= tolerance_m
                         for start, end in pairwise(b)) for point in a)
        if nearby < 56:
            return False
    return True


def segment_distance(point, start, end):
    # Local projection for comparison within the two-kilometer corridor tolerance.
    x_scale = 111_195 * cos(radians(point[1]))
    ax, ay = (start[0] - point[0]) * x_scale, (start[1] - point[1]) * 111_195
    bx, by = (end[0] - point[0]) * x_scale, (end[1] - point[1]) * 111_195
    dx, dy = bx - ax, by - ay
    length_sq = dx * dx + dy * dy
    t = min(1, max(0, -(ax * dx + ay * dy) / length_sq)) if length_sq else 0
    return ((ax + t * dx) ** 2 + (ay + t * dy) ** 2) ** .5
