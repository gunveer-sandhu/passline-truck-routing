import logging
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from threading import BoundedSemaphore, Event, Lock
from time import monotonic
from uuid import uuid4

from .domain import PlanError

logger = logging.getLogger(__name__)
PLAN_SECONDS = 20
MAX_ACTIVE_PLANS = 2
MAX_PLAN_RESULTS = 24
RESULT_SECONDS = 180
TERMINAL = {"complete", "failed", "cancelled"}


def timed_out():
    return PlanError("plan_timeout", "This trip took too long to plan. Try again.", 504)


class PlanBudget:
    def __init__(self, seconds=PLAN_SECONDS, report=None):
        self.deadline = monotonic() + seconds
        self.cancelled = Event()
        self.report = report

    def remaining(self):
        if self.cancelled.is_set():
            raise PlanError("plan_cancelled", "Live planning was cancelled.", 409)
        remaining = self.deadline - monotonic()
        if remaining <= 0:
            raise timed_out()
        return remaining

    def wait(self, seconds):
        self.cancelled.wait(min(seconds, self.remaining()))
        self.remaining()

    def stage(self, status):
        self.remaining()
        if self.report:
            self.report(status)


@dataclass
class PlanJob:
    budget: PlanBudget
    status: str = "routing"
    plan: dict | None = None
    error: dict | None = None
    expires: float = float("inf")

    def finish(self, status, *, plan=None, error=None):
        if self.status not in TERMINAL:
            self.status, self.plan = status, plan
            self.error = {"code": error.code, "message": str(error)} if error else None
            self.expires = monotonic() + RESULT_SECONDS

    def snapshot(self, job_id):
        result = {"id": job_id, "status": self.status}
        if self.status == "complete":
            result["plan"] = self.plan
        elif self.status == "failed":
            result["error"] = self.error
        return result


class PlanJobs:
    def __init__(self, capacity=MAX_ACTIVE_PLANS, seconds=PLAN_SECONDS):
        self.slots = BoundedSemaphore(capacity)
        self.executor = ThreadPoolExecutor(max_workers=capacity, thread_name_prefix="plan")
        self.lock = Lock()
        self.seconds = seconds
        self.jobs = {}

    def _admit(self):
        if not self.slots.acquire(blocking=False):
            raise PlanError("planner_busy", "Live planning is busy. Try again in a few seconds.", 503)

    def run_now(self, work):
        self._admit()
        budget = PlanBudget(self.seconds)
        try:
            result = work(budget)
            budget.remaining()
            return result
        finally:
            self.slots.release()

    def start(self, work):
        self._admit()
        job_id = uuid4().hex
        job = PlanJob(PlanBudget(self.seconds, report=lambda status: self._progress(job_id, status)))
        try:
            with self.lock:
                now = monotonic()
                self.jobs = {key: value for key, value in self.jobs.items() if value.expires > now}
                while len(self.jobs) >= MAX_PLAN_RESULTS:
                    oldest_finished = next(key for key, value in self.jobs.items() if value.status in TERMINAL)
                    del self.jobs[oldest_finished]
                self.jobs[job_id] = job
                try:
                    self.executor.submit(self._run_job, job, work)
                except RuntimeError as exc:
                    del self.jobs[job_id]
                    raise PlanError("planner_unavailable", "Live planning is restarting. Try again shortly.", 503) from exc
        except Exception:
            self.slots.release()
            raise
        return {"id": job_id, "status": "routing"}

    def _progress(self, job_id, status):
        with self.lock:
            job = self.jobs.get(job_id)
            if job and job.status not in TERMINAL:
                job.status = status

    def _run_job(self, job, work):
        try:
            job.budget.remaining()
            plan = work(job.budget)
            job.budget.remaining()
            with self.lock:
                job.finish("complete", plan=plan)
        except PlanError as exc:
            with self.lock:
                job.finish("failed", error=exc)
        except Exception:
            logger.exception("Live planning failed")
            with self.lock:
                job.finish("failed", error=PlanError("planner_error", "Live planning failed. Try again.", 500))
        finally:
            self.slots.release()

    def get(self, job_id, *, cancel=False):
        with self.lock:
            job = self.jobs.get(job_id)
            now = monotonic()
            if job is None or job.expires <= now:
                self.jobs.pop(job_id, None)
                raise PlanError("plan_not_found", "This live plan has expired. Start a new comparison.", 404)
            if job.status not in TERMINAL:
                if job.budget.deadline <= now:
                    job.finish("failed", error=timed_out())
                elif cancel:
                    job.budget.cancelled.set()
                    job.finish("cancelled")
            return job.snapshot(job_id)


# One process owns these jobs. The production container runs one Gunicorn worker.
planner = PlanJobs()
