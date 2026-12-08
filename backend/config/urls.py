from django.urls import path, re_path

from routing import views

urlpatterns = [
    path("", views.index),
    re_path(r"^api/health/?$", views.health),
    re_path(r"^api/places/?$", views.places),
    re_path(r"^api/demo/?$", views.demo),
    re_path(r"^api/plan/?$", views.plan),
]
