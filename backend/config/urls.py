from django.urls import path, re_path

from routing import views

urlpatterns = [
    path("", views.index),
    re_path(r"^api/health/?$", views.health),
    re_path(r"^api/places/?$", views.places),
    re_path(r"^api/demo/?$", views.demo),
    re_path(r"^api/plan/?$", views.plan),
    re_path(r"^api/plans/?$", views.start_plan),
    re_path(r"^api/plans/(?P<job_id>[0-9a-f]{32})/?$", views.plan_job),
]
