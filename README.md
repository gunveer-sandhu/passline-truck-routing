# Passline

Passline compares truck routes using the weather forecast at each checkpoint ETA. It opens on a Seattle-to-Spokane replay with captured Valhalla road geometry and simulated weather. The replay runs without a routing or forecast API call, and the live planner uses Valhalla and Open-Meteo.

## Live app

[Open Passline on Render](https://passline-truck-routing.onrender.com/)

Render's Free web service can take about a minute to wake after it has been idle. [Render Free service limits](https://render.com/docs/free)

## Try it

1. Choose **Inspect affected stretch**. The recommended I-90 / US-395 route adds about 30 minutes and avoids 25 estimated No Travel miles on I-90. The deciding checkpoint on I-90 is at mile 175, around 10:55 a.m. Pacific, with 52.5 mph forecast sustained wind at a 42,000 lb payload. Open **Ranking details** to see the numerical tie-breakers against the next eligible route and why I-90 was excluded.
2. Open **Sample trip options** next to the trip summary to replay the comparisons below. The forecast clock is fixed. Changing departure changes when the truck encounters the same weather.
3. Choose **Wind**, **Rain**, or **Snow** and scrub the 0–48 hour corridor forecast. Choose **Show on forecast** at a checkpoint to jump to its nearest hourly frame. Route segments retain the classification at each checkpoint's ETA.
4. For a live trip, search by U.S. city, city and state, or ZIP code. Select a suggestion for each endpoint, set the departure, payload, and checkpoint spacing, and select **Compare live routes**. The departure field uses the origin's time zone. The previous comparison stays visible while routing and forecasts load. **Cancel planning** stops the current comparison, and **Retry same trip** reuses the submitted inputs after a temporary failure, cancellation, or missing checkpoint forecast.

| Replay | Expected result |
| --- | --- |
| Seattle to Spokane, 8 a.m., 42,000 lb, 25 mi | I-90 / US-395 wins. I-90's mile 175 checkpoint represents miles 162.5–187.5 and triggers No Travel. |
| Same weather and ETA, 30,000 → 30,001 lb | The mile 175 checkpoint moves from Severe to No Travel. I-90 / US-395 remains recommended. |
| Same weather and payload, depart at 8 p.m. | US-2 wins on Severe miles despite having 50 High-risk miles. |
| Mountain snow, 8 a.m., 42,000 lb, 25 mi | US-2 is the only eligible route. In the sample, 3.595 in/h of snowfall near Snoqualmie Pass puts 25 mi of each I-90 alternative in forecast No Travel. |
| Passing rain, 8 a.m. → 8 p.m., 42,000 lb, 25 mi | I-90 / US-395 wins in the morning, when I-90 has 50 Severe miles. I-90 wins on drive time in the evening after the rain clears. |
| No recommended route | All three routes stay visible and Passline withholds a recommendation. The sample includes a No Travel wind reading, a No Travel rain rate, and missing coverage. |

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

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Vite proxies API requests to Django. The app requires no database migrations. Completed live results are available from memory for up to three minutes.

## How planning works

| Step | Behavior |
| --- | --- |
| Route options | Valhalla requests truck alternatives. When fewer than three qualify, Passline tries up to two alternate costing strategies. The duplicate filter considers continuous divergences so short detours can survive even where corridors overlap. The app reports when fewer than three practical options qualify. |
| Timing | Routing maneuver distances and durations are distributed along the road geometry. Checkpoints include the start, each requested mileage interval, and the exact destination. The resulting ETAs are drive-time estimates. |
| Weather | Live comparisons use Open-Meteo hourly model forecasts. Wind is interpolated at each ETA. Rain (including showers) and snowfall use the accumulation bucket containing the ETA, converted to inches per hour. Shared coordinates are deduplicated and matching weather responses can be reused for 15 minutes. |
| Risk | The highest of wind, rain, or snow determines the checkpoint's category after wind/load escalation. A measured No Travel condition remains decisive when other fields are missing. Otherwise incomplete evidence is Unknown. Each checkpoint represents the road between the midpoints to its neighbors. Exposure is measured in miles and the distance-weighted average uses a 0–4 scale. |
| Recommendation | No Travel or unknown checkpoint risk makes a route ineligible. Eligible routes are ranked by Severe miles, then High miles, then average risk, then drive time. Ranking details show the server's comparison values and mark the first deciding metric. A complete tie uses provider order. |
| Forecast | The server samples a regular projected grid around the three corridors. The browser interpolates 49 hourly fields within sampled coverage, with softened edges and fixed scales in mph or in/h. Wind uses speed contours, rain uses a continuous teal wash, and snow uses a violet stipple. Hatching marks missing readings. Scrubbing reuses data already in the browser. The live timeline begins at departure, and the sample timeline is anchored to its scenario. |

### Thresholds

| Condition | Low | Moderate | High | Severe | No Travel |
| --- | --- | --- | --- | --- | --- |
| Sustained wind (mph) | <25 | 25–<35 | 35–<45 | 45–<55 | ≥55 |
| Rain (in/h) | <0.10 | 0.10–<0.25 | 0.25–<0.50 | 0.50–1.00 | >1.00 |
| Snow (in/h) | <0.5 | 0.5–<1.0 | 1.0–<2.0 | 2.0–3.0 | >3.0 |

Wind of 45–<55 mph escalates to No Travel above 30,000 lb. Wind of 35–<45 mph escalates to Severe above 40,000 lb. Exact shared rain and snow boundaries use the higher category, with the explicit upper Severe bounds inclusive.

The app accepts payloads of 0–60,000 lb, departures up to 10 days ahead, and trips up to 1,500 routed miles. Valhalla uses its default truck profile. Payload affects weather risk, and vehicle dimensions and gross weight are outside the trip form. Drive-time estimates exclude stops. Check official road advisories and restrictions before a trip.

Live planning admits up to two jobs in one server process and returns a retryable response when both slots are busy. Each job has a 20-second deadline. Cancellation skips further provider work and preserves the last result in the browser. A provider call already on the wire can take until its I/O timeout to release the slot. The included container uses one Gunicorn worker so job state and status requests share that process.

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

### Verified results

| Check | Observed result |
| --- | --- |
| Production build and regression tests | Frontend production build passed locally. 35 Django tests and 21 Playwright checks passed, including exact rain thresholds, automated Axe checks, the 390 px touch layout, and a close drive-time tie-break. Independent checks covered the trip form, all four sample trips, route and checkpoint controls, and map controls on desktop and narrow screens. |
| Hosted app | The public page, compiled assets, health endpoint, 49-frame sample, and U.S. ZIP search returned HTTP 200. The Seattle-to-Spokane live comparison returned three truck routes with hourly forecast readings. The browser reached +48 hours and opened the map guide at 390 px without horizontal overflow. |
| Live trips | The Seattle city-center trip to Spokane returned three routes. A separate trip from Seattle ZIP 98101 to Spokane returned two, and Valdez to Glennallen returned one. Each showed 49 weather frames and reported when fewer than three routes were available. |
| Fault recovery | Routing HTTP 503 kept the previous comparison visible and retry returned three routes. A weather HTTP 503 kept the route visible as Unknown. Retrying restored 49 frames for the one available Port Angeles to Forks route. Cancel returned a confirmed server cancellation and preserved the last result. |
| Cold start | Fresh container from an already-built image reached health in **1.92 s**. In fresh Chrome contexts, the sample decision appeared in **0.41 s desktop / 0.42 s touch emulation**. Map controls appeared in **1.76 s / 1.30 s**. |
| Uncached plan | Seattle to Spokane at 10-mile spacing acknowledged the request in **7 ms** and displayed the live result in **7.50 s**. Passline's in-memory cache was empty for the trip. Upstream cache state is unknown. |
| Forecast scrub | All 49 hourly positions checked. In a continuous local Chrome scrub, frame callback intervals were **12.7 ms desktop / 12.6 ms touch emulation at p95**, with **zero additional network requests**. |

Timings are single local measurements on Windows with Docker Desktop and Chromium, using a 1440 px-wide desktop viewport and 390×844 touch emulation.

An earlier CI run passed Django and Vite, then hit the 12-minute job limit while installing Playwright's Ubuntu dependencies. The updated workflow uses the runner's preinstalled Chrome on Ubuntu 24.04 and passed all three checks on GitHub. [Timed-out run](https://github.com/gunveer-sandhu/passline-truck-routing/actions/runs/48099350981) · [Passing run](https://github.com/gunveer-sandhu/passline-truck-routing/actions/runs/48244473695)

## Run the container

```sh
docker build -t passline .
docker run --rm -p 127.0.0.1:8080:8080 passline
```

The Docker image serves the Vite build and Django from one origin at port 8080. The deployment health check is `GET /api/health`. The Blueprint generates a Django secret and selects a free Docker web service. [Deploy with the Render Blueprint](https://render.com/deploy?repo=https://github.com/gunveer-sandhu/passline-truck-routing)

| Endpoint | Purpose |
| --- | --- |
| `GET /api/places?q=Seattle` | Search for typed origin and destination locations |
| `POST /api/plans` | Start a bounded live job with resolved places, departure instant, payload, and spacing |
| `GET /api/plans/{id}` | Read progress or the completed result |
| `DELETE /api/plans/{id}` | Cancel a live job |
| `POST /api/plan` | Synchronous compatibility endpoint with the same deadline and capacity |
| `GET /api/demo?spacingMi=25&weightLb=42000&departureOffsetHours=12&scenario=washington` | Replay a fixed sample, with selectable departure, payload, and mileage interval |
| `GET /api/health` | Verify process availability |

Routing, forecast, and geocoding endpoints can be set with `VALHALLA_URL`, `WEATHER_API_URL`, and `GEOCODING_API_URL`. Set `DJANGO_ALLOWED_HOSTS` for a custom domain. The default endpoints are public, best-effort services for low-volume evaluation. Review the [Valhalla demo policy](https://github.com/valhalla/valhalla#demo-server) and [Open-Meteo terms](https://open-meteo.com/en/terms) before a wider deployment.

Route and place data come from [Valhalla](https://valhalla.github.io/valhalla/) and [Open-Meteo](https://open-meteo.com/). The map uses [VersaTiles](https://versatiles.org/), [OpenStreetMap](https://www.openstreetmap.org/copyright), and ESA WorldCover.
