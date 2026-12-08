from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass
from itertools import accumulate, pairwise
from math import ceil, cos, floor, radians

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
    reference_lon, start_lat = existing.points[0]
    x_scale = 111_195 * cos(radians((start_lat + existing.points[-1][1]) / 2))
    tolerance, cell_size = 650, 5000
    shortest = min(candidate.miles[-1], existing.miles[-1])
    sample_interval = max(.2, min(1, shortest / 25))
    continuous_limit = max(.6, min(3, shortest * .10))
    aggregate_limit = 2 * continuous_limit

    def project(point):
        longitude, latitude = point
        return ((longitude - reference_lon + 180) % 360 - 180) * x_scale, (latitude - start_lat) * 111_195

    def matches(first, second):
        buckets = defaultdict(list)
        length = second.miles[-1]
        steps = ceil(length / sample_interval)
        trace = (project(second.at(length * i / steps).point) for i in range(steps + 1))
        for a, b in pairwise(trace):
            left, right = sorted((a[0], b[0]))
            bottom, top = sorted((a[1], b[1]))
            for x in range(floor((left - tolerance) / cell_size), floor((right + tolerance) / cell_size) + 1):
                for y in range(floor((bottom - tolerance) / cell_size), floor((top + tolerance) / cell_size) + 1):
                    buckets[x, y].append((a, b))

        steps = ceil(first.miles[-1] / sample_interval)
        width = first.miles[-1] / steps
        consecutive, total = 0, 0
        for i in range(steps):
            point = project(first.at((i + .5) * width).point)
            neighbors = buckets.get((floor(point[0] / cell_size), floor(point[1] / cell_size)), ())
            if any(segment_distance_sq(point, a, b) <= tolerance ** 2 for a, b in neighbors):
                consecutive = 0
                continue
            consecutive += width
            total += width
            # A short, continuous bypass can matter even if most of both routes coincide.
            if consecutive >= continuous_limit or total >= aggregate_limit:
                return False
        return True

    return matches(candidate, existing) and matches(existing, candidate)


def segment_distance_sq(point, start, end):
    ax, ay = start[0] - point[0], start[1] - point[1]
    dx, dy = end[0] - start[0], end[1] - start[1]
    length_sq = dx * dx + dy * dy
    t = min(1, max(0, -(ax * dx + ay * dy) / length_sq)) if length_sq else 0
    return (ax + t * dx) ** 2 + (ay + t * dy) ** 2
