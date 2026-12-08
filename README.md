# Passline

Passline compares truck routes using the weather forecast at each checkpoint ETA. It opens on a Seattle-to-Spokane replay with captured Valhalla road geometry and simulated weather. The replay runs without a routing or forecast API call, and the live planner uses Valhalla and Open-Meteo.

## Try it

1. Choose **Inspect affected stretch**. The recommended I-90 / US-395 route adds about 30 minutes and avoids 25 estimated No Travel miles on I-90. The deciding checkpoint on I-90 is at mile 175, around 10:55 a.m. Pacific, with 52.5 mph forecast sustained wind at a 42,000 lb payload.
2. Use **Explore sample** to replay the comparisons below. The forecast clock is fixed. Changing departure changes when the truck encounters the same weather.
3. Choose **Wind**, **Rain**, or **Snow** and scrub the 0–48 hour corridor forecast. Choose **Show on forecast** at a checkpoint to jump to its nearest hourly frame. Route segments retain the classification at each checkpoint's ETA.
4. For a live trip, search for cities or postal codes, set the departure, payload, and checkpoint spacing, and select **Compare live routes**. The departure field uses the origin's time zone.

| Replay | Expected result |
| --- | --- |
| Seattle to Spokane, 8 a.m., 42,000 lb, 25 mi | I-90 / US-395 wins. I-90's mile 175 checkpoint represents miles 162.5–187.5 and triggers No Travel. |
| Same weather and ETA, 30,000 → 30,001 lb | The mile 175 checkpoint moves from Severe to No Travel. I-90 / US-395 remains recommended. |
| Same weather and payload, depart at 8 p.m. | US-2 wins on Severe miles despite having 50 High-risk miles. |
| No route eligible | All three routes stay visible and Passline withholds a recommendation. The sample includes a No Travel wind reading, a No Travel rain rate, and missing coverage. |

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
| Route options | Valhalla requests truck alternatives. When fewer than three qualify, Passline tries up to two alternate costing strategies. The duplicate filter considers continuous divergences so short detours can survive even where corridors overlap. The app reports when fewer than three practical options qualify. |
| Timing | Routing maneuver distances and durations are distributed along the road geometry. Checkpoints include the start, each requested mileage interval, and the exact destination. The resulting ETAs are drive-time estimates. |
| Weather | Open-Meteo hourly wind is interpolated at each ETA. Rain (including showers) and snowfall use the accumulation bucket containing the ETA, converted to inches per hour. Checkpoint weather is grouped into coordinate batches, with shared points deduplicated. |
| Risk | The highest of wind, rain, or snow determines the checkpoint's category after wind/load escalation. A measured No Travel condition remains decisive when other fields are missing. Otherwise incomplete evidence is Unknown. Each checkpoint represents the road between the midpoints to its neighbors. Exposure is measured in miles and the distance-weighted average uses a 0–4 scale. |
| Recommendation | No Travel or missing checkpoint weather makes a route ineligible. The eligible routes are ranked by Severe miles, then High miles, then average risk, then drive time. A perfect tie uses provider order. |
| Forecast | The server samples wind, rain, and snow on a regular projected grid around the three corridors. The browser draws 49 frames with normalized spatial interpolation, a fixed scale in mph or in/h, and a distinct treatment for missing coverage. Scrubbing reuses data already in the browser. The live timeline begins at departure, and the sample timeline is anchored to its scenario. |

### Thresholds

| Condition | Low | Moderate | High | Severe | No Travel |
| --- | --- | --- | --- | --- | --- |
| Sustained wind (mph) | <25 | 25–<35 | 35–<45 | 45–<55 | ≥55 |
| Rain (in/h) | <0.10 | 0.10–<0.25 | 0.25–<0.50 | 0.50–1.00 | >1.00 |
| Snow (in/h) | <0.5 | 0.5–<1.0 | 1.0–<2.0 | 2.0–3.0 | >3.0 |

Wind of 45–<55 mph escalates to No Travel above 30,000 lb. Wind of 35–<45 mph escalates to Severe above 40,000 lb. Exact shared rain and snow boundaries use the higher category, with the explicit upper Severe bounds inclusive.

The app accepts payloads of 0–60,000 lb and departures up to 10 days ahead. Valhalla uses its default truck profile. Payload affects weather risk, and vehicle dimensions and gross weight are outside the trip form. Forecasts and map restrictions should be checked against local road advisories before a trip.

## Verify locally

```sh
python backend/manage.py test routing
npm --prefix frontend run build
```

With the Python environment activated, run the browser suite from `frontend`:

```sh
npx playwright install chromium
npm run test:e2e
```

The browser suite runs the compiled app and Django from one origin. It controls the basemap response and exercises the real sample API, so the replay tests are repeatable during provider outages. Set `PASSLINE_TEST_URL` to check a running local build, or `PASSLINE_TEST_BROWSER=chrome` to use an installed Chrome.

## Run the container

```sh
docker build -t passline .
docker run --rm -p 8080:8080 passline
```

The Docker image serves the Vite build and Django from one origin at port 8080. The deployment health check is `GET /api/health`. The [Render blueprint](https://render.com/deploy?repo=https://github.com/gunveer-sandhu/passline-truck-routing) generates a Django secret and selects a free Docker web service. Render may take a moment to wake a free service after it has been idle.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/places?q=Seattle` | Search for typed origin and destination locations |
| `POST /api/plan` | Plan a trip with resolved places, a departure instant, payload, and checkpoint spacing |
| `GET /api/demo?spacingMi=25&weightLb=42000&departureOffsetHours=12&scenario=washington` | Replay a fixed sample, with selectable departure, payload, and mileage interval |
| `GET /api/health` | Verify process availability |

Routing, forecast, and geocoding endpoints can be set with `VALHALLA_URL`, `WEATHER_API_URL`, and `GEOCODING_API_URL`. Set `DJANGO_ALLOWED_HOSTS` for a custom domain. Public provider limits are suitable for assessment traffic. Use provider endpoints sized and licensed for any larger deployment.

Route and place data come from [Valhalla](https://valhalla.github.io/valhalla/) and [Open-Meteo](https://open-meteo.com/). The map uses [VersaTiles](https://versatiles.org/), [OpenStreetMap](https://www.openstreetmap.org/copyright), and ESA WorldCover.
