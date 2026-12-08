# Passline

Passline compares truck routes using the weather forecast at each estimated checkpoint arrival. It starts with a Seattle-to-Spokane sample using real road geometry and simulated weather. The sample runs without a routing or forecast API call.

## Try it

1. Start with **Sample trip**. Passline recommends I-90 / US-395 even though I-90 is about 30 minutes faster. The sample flags 25 miles on I-90 as No Travel for a 42,000 lb load.
2. Select I-90, then select mile 175 in **ETA checkpoints** to see the load rule on the map.
3. Move **Corridor forecast** from 0 to 48 hours. The overlay changes hour by hour while the checkpoint risks continue to reflect the ETA at each location.
4. Choose or search for two cities or postal codes, adjust departure, load, or checkpoint spacing, and select **Compare routes** to request a live trip. Enter the departure in the origin’s time zone.

## Run locally

Requirements are Python 3.13 or newer and Node.js 22.12 or newer. The default providers require no keys for low-volume evaluation.

```sh
python -m venv .venv
# macOS or Linux
source .venv/bin/activate
# Windows PowerShell uses .\.venv\Scripts\Activate.ps1
python -m pip install -r backend/requirements.txt
python backend/manage.py runserver 127.0.0.1:8000
```

In a second terminal:

```sh
cd frontend
npm ci
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies API requests to Django. The app stores no trip history and requires no database migrations.

## How planning works

| Step | Behavior |
| --- | --- |
| Route options | Valhalla requests truck alternatives. When it returns fewer than three distinct corridors, Passline tries up to two alternate costing strategies through the same API. Candidates more than 60% slower than the fastest or over the routed-distance limit are filtered out. The app reports when fewer than three options qualify. |
| Timing | Routing maneuver distances and durations are distributed along the road geometry. Checkpoints include the start, each requested mileage interval, and the exact destination. Their ETAs use the cumulative segment timings. |
| Weather | Open-Meteo hourly wind is interpolated at each ETA. Rain (including showers) and snowfall use the accumulation bucket containing the ETA, converted to inches per hour. Checkpoint weather is grouped into coordinate batches, with shared points deduplicated. |
| Risk | The highest of wind, rain, or snow determines the checkpoint’s category after wind/load escalation. Each checkpoint owns the road distance between the midpoints to its neighbors. The risk bar shows those miles and the average is distance-weighted on a 0–4 scale. |
| Recommendation | No Travel or missing checkpoint weather makes a route ineligible. The eligible routes are ranked by Severe miles, then High miles, then average risk, then drive time. A perfect tie uses provider order. |
| Forecast | The server samples the trip corridor both on and beside the road for 49 hourly frames beginning at departure. The overlay shows combined wind/load, rain, and snowfall intensity. The browser reuses those frames during scrubbing and leaves missing samples empty. |

### Thresholds

| Condition | Low | Moderate | High | Severe | No Travel |
| --- | --- | --- | --- | --- | --- |
| Sustained wind (mph) | <25 | 25–<35 | 35–<45 | 45–<55 | ≥55 |
| Rain (in/h) | <0.10 | 0.10–<0.25 | 0.25–<0.50 | 0.50–1.00 | >1.00 |
| Snow (in/h) | <0.5 | 0.5–<1.0 | 1.0–<2.0 | 2.0–3.0 | >3.0 |

Wind of 45–<55 mph escalates to No Travel above 30,000 lb. Wind of 35–<45 mph escalates to Severe above 40,000 lb. Exact shared rain and snow boundaries use the higher category, with the explicit upper Severe bounds inclusive.

The app accepts payloads of 0–60,000 lb and departures up to 10 days ahead. Valhalla uses its default truck profile. Payload affects weather risk, and vehicle dimensions and gross weight are outside the trip form. Forecasts and map restrictions should be checked against local road advisories before a trip.

## Verify and deploy

```sh
python backend/manage.py test routing
npm --prefix frontend run build

docker build -t passline .
docker run --rm -p 8080:8080 passline
```

The Docker image serves the Vite build and Django from one origin at port 8080. The deployment health check is `GET /api/health`. The [Render blueprint](https://render.com/deploy?repo=https://github.com/gunveer-sandhu/passline-truck-routing) generates a Django secret and selects a free Docker web service. Render may take a moment to wake a free service after it has been idle.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/places?q=Seattle` | Search for typed origin and destination locations |
| `POST /api/plan` | Plan a trip with resolved places, a departure instant, payload, and checkpoint spacing |
| `GET /api/demo?spacingMi=25&weightLb=42000` | Generate the reproducible sample |
| `GET /api/health` | Verify process availability |

Routing, forecast, and geocoding endpoints can be set with `VALHALLA_URL`, `WEATHER_API_URL`, and `GEOCODING_API_URL`. Set `DJANGO_ALLOWED_HOSTS` for a custom domain. Public provider limits are suitable for assessment traffic. Use provider endpoints sized and licensed for any larger deployment.

Route and place data come from [Valhalla](https://valhalla.github.io/valhalla/) and [Open-Meteo](https://open-meteo.com/). The map uses [VersaTiles](https://versatiles.org/), [OpenStreetMap](https://www.openstreetmap.org/copyright), and ESA WorldCover.
