import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import type { Plan } from '../src/types'

const localBasemap = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#eef2ec' } }],
}

const routeComparison = (page: Page) => page.getByRole('region', { name: 'Route comparison' })

test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.versatiles.org/**', route => route.fulfill({
    json: localBasemap,
    headers: { 'Access-Control-Allow-Origin': '*' },
  }))
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Route planner' })).toBeVisible()
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(3)
})

test.describe('when the device and origin use different time zones', () => {
  test.use({ timezoneId: 'Asia/Kolkata' })

  test('requires a selected place and lets keyboard and mouse users reopen results', async ({ page }) => {
    await page.route('**/api/places?*', route => route.fulfill({ json: {
      places: new URL(route.request().url()).searchParams.get('q') === 'Springfield' ? [
        { id: 'springfield-il', label: 'Springfield, IL', lat: 39.8, lon: -89.65, timezone: 'America/Chicago', countryCode: 'US' },
        { id: 'springfield-ma', label: 'Springfield, MA', lat: 42.1, lon: -72.59, timezone: 'America/New_York', countryCode: 'US' },
      ] : [],
    } }))
    const planRequests: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/plans') planRequests.push(request.url())
    })
    const origin = page.getByRole('combobox', { name: 'Origin' })
    const results = page.getByRole('listbox', { name: 'Origin matches' })
    const illinois = results.getByRole('option', { name: 'Springfield, IL' })
    const massachusetts = results.getByRole('option', { name: 'Springfield, MA' })
    await expect(origin).toHaveAttribute('placeholder', 'U.S. city or ZIP')
    await expect(origin).toHaveAttribute('maxlength', '120')
    await origin.fill('Springfield')
    await expect(results.getByRole('option')).toHaveCount(2)
    await origin.press('ArrowUp')
    await expect(massachusetts).toHaveAttribute('aria-selected', 'true')
    await origin.press('Escape')
    await expect(results).toBeHidden()
    await origin.press('ArrowDown')
    await expect(illinois).toHaveAttribute('aria-selected', 'true')

    await origin.press('Tab')
    await expect(results).toBeHidden()
    await page.keyboard.press('Shift+Tab')
    await expect(origin).toBeFocused()
    await origin.press('ArrowDown')
    await expect(illinois).toHaveAttribute('aria-selected', 'true')
    await origin.press('Escape')
    await origin.click()
    await expect(illinois).toHaveAttribute('aria-selected', 'false')

    await page.getByRole('button', { name: 'Compare live routes' }).click()
    await expect(page.getByRole('alert')).toContainText(/suggestions/i)
    expect(planRequests).toEqual([])
    await origin.fill('An unresolved address')
    await expect(page.getByText('No matches. Try a U.S. city or ZIP code.')).toBeVisible()
    await origin.fill('Springfield')
    await expect(illinois).toBeVisible()
    await origin.press('ArrowDown')
    await origin.press('Enter')
    await expect(origin).toHaveValue('Springfield, IL')
    await expect(results).toBeHidden()
  })
})

test('validates the departure window and omits retry for trips that need different inputs', async ({ page }) => {
  const id = 'e'.repeat(32)
  let starts = 0
  await page.route('**/api/plans', route => {
    starts += 1
    return starts === 1
      ? route.fulfill({ status: 400, json: { error: { code: 'same_place', message: 'Choose two different locations.' } } })
      : route.fulfill({ status: 202, json: { id, status: 'routing' } })
  })
  await page.route(`**/api/plans/${id}`, route => route.fulfill({ json: {
    id, status: 'failed', error: { code: 'no_routes', message: 'No truck route was found. Choose a different trip.' },
  } }))
  const departure = page.locator('#departure')
  const original = await departure.inputValue()
  const compare = page.getByRole('button', { name: 'Compare live routes' })
  await departure.fill('2000-01-01T12:00')
  await compare.click()
  expect(await departure.evaluate(input => (input as HTMLInputElement).validity.rangeUnderflow)).toBe(true)
  await departure.fill('2100-01-01T12:00')
  await compare.click()
  expect(await departure.evaluate(input => (input as HTMLInputElement).validity.rangeOverflow)).toBe(true)
  expect(starts).toBe(0)

  await departure.fill(original)
  await compare.click()
  await expect(page.getByRole('alert')).toContainText('Choose two different locations.')
  await expect(page.getByRole('button', { name: 'Retry same trip' })).toBeHidden()
  await compare.click()
  await expect(page.getByRole('alert')).toContainText('No truck route was found.')
  await expect(page.getByRole('button', { name: 'Retry same trip' })).toBeHidden()
  await expect(page.getByText('Sample data', { exact: true })).toBeVisible()
})

test('follows the sample recommendation to the affected I-90 checkpoint', async ({ page }) => {
  await expect(routeComparison(page).getByRole('button', { name: /Recommended.*US-395/ })).toBeVisible()
  const inspect = page.getByRole('button', { name: 'Inspect affected stretch' })
  await expect(inspect).toBeVisible()
  await inspect.press('Enter')
  await expect(routeComparison(page).locator('.route-card[aria-pressed="true"]'))
    .toContainText(/I-90.*No travel/i)
  await expect(page.getByRole('region', { name: /ETA checkpoints/i })
    .getByRole('button', { name: /175.*No travel/i })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText(/162\.5.*187\.5/).first()).toBeVisible()
  await expect(page.getByText(/52\.5 mph/).first()).toBeVisible()
})

test('renders all 49 forecast positions without another API call', async ({ page, request }) => {
  const sample = await (await request.get('/api/demo')).json() as Plan
  expect(sample.forecast.frames.map(frame => frame.hour)).toEqual(Array.from({ length: 49 }, (_, hour) => hour))
  expect(sample.forecast.frames.every(frame => frame.values.length === sample.forecast.grid.active.length)).toBe(true)
  const canvas = page.locator('.maplibregl-canvas')
  const slider = page.getByRole('slider', { name: 'Corridor forecast' })
  await expect(canvas).toBeVisible()
  await expect(slider).toBeEnabled()
  await slider.press('Home')
  await slider.blur()
  const first = await canvas.screenshot()
  const requests: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url())
  })
  for (const frame of sample.forecast.frames.slice(1)) {
    await slider.press('ArrowRight')
    await expect(slider).toHaveValue(String(frame.hour))
    await expect(slider).toHaveAttribute('aria-valuetext', new RegExp(`^\\+${frame.hour} hours,`))
  }
  await slider.blur()
  await expect(slider).toHaveValue('48')
  await expect.poll(async () => (await canvas.screenshot()).equals(first)).toBe(false)
  expect(requests).toEqual([])
  await expect(routeComparison(page).getByRole('button', { name: /Recommended.*US-395/ })).toBeVisible()
})

test('opens map help from the keyboard and can jump to a checkpoint forecast', async ({ page }) => {
  const guide = page.getByRole('button', { name: 'Map guide' })
  await guide.press('Enter')
  await expect(page.getByRole('heading', { name: 'How to read the map' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'How to read the map' })).toBeHidden()

  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await page.getByRole('button', { name: 'Show on forecast' }).click()
  const slider = page.getByRole('slider', { name: 'Corridor forecast' })
  await expect(slider).toHaveValue('3')
  await expect(slider).toBeFocused()
  await expect(slider).toBeInViewport({ ratio: 1 })
  await expect(page.getByText(/checkpoint ETA.*nearest map hour shown/i)).toBeVisible()
  await page.getByRole('radio', { name: 'Rain', exact: true }).press('Space')
  await expect(page.getByRole('img', { name: /Rain scale.*in\/h/ })).toBeVisible()
})

test('map route selection, zoom, and fit stay in sync with the checkpoint list', async ({ page }) => {
  const route = page.getByRole('button', { name: 'Select route A, I-90' })
  await route.press('Enter')
  await expect(route).toHaveAttribute('aria-pressed', 'true')
  await expect(routeComparison(page).locator('.route-card[aria-pressed="true"]'))
    .toContainText(/I-90.*No Travel/i)
  const canvas = page.locator('.maplibregl-canvas')
  const overview = await canvas.screenshot()
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await expect.poll(async () => (await canvas.screenshot()).equals(overview)).toBe(false)
  await page.getByRole('button', { name: 'Fit route map' }).click()
  await expect(route).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: /175.*No Travel/i })).toBeVisible()
})

test('opens and closes sample trip options from the keyboard without changing the results', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'Sample trip options' })
  const settings = page.getByRole('region', { name: 'Sample trip settings' })
  const recommended = routeComparison(page).getByRole('button', { name: /Recommended.*US-395/ })
  await expect(trigger).toHaveCount(1)
  await expect(page.getByRole('banner').getByRole('button', { name: /Sample trip options|Explore sample/i })).toHaveCount(0)
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(settings).toBeHidden()
  const requests: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/demo') requests.push(request.url())
  })

  await trigger.press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Tab')
  const scenario = settings.getByRole('combobox', { name: 'Weather scenario' })
  await expect(scenario).toBeFocused()
  await expect(scenario).toHaveValue('washington')
  await expect(recommended).toBeVisible()

  await page.keyboard.press('Shift+Tab')
  await expect(trigger).toBeFocused()
  await page.keyboard.press('Space')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(settings).toBeHidden()
  await expect(recommended).toBeVisible()
  expect(requests).toEqual([])
})

test('one pound changes the selected checkpoint without changing the forecast', async ({ page }) => {
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await page.getByRole('button', { name: 'Show on forecast' }).click()
  await page.getByRole('button', { name: 'Sample trip options' }).click()
  const replay = page.getByRole('region', { name: 'Sample trip settings' })
  const checkpoints = page.getByRole('region', { name: /ETA checkpoints/i })
  const forecast = page.getByRole('slider', { name: 'Corridor forecast' })

  const lighterResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get('weightLb') === '30000')
  await replay.getByRole('radio', { name: '30,000 lb', exact: true }).check()
  const lighter = await (await lighterResponse).json() as Plan
  await expect(checkpoints.getByRole('button', { name: /175.*Severe/i })).toHaveAttribute('aria-pressed', 'true')
  await expect(forecast).toHaveValue('3')

  const heavierResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get('weightLb') === '30001')
  await replay.getByRole('radio', { name: '30,001 lb', exact: true }).check()
  const heavier = await (await heavierResponse).json() as Plan
  await expect(checkpoints.getByRole('button', { name: /175.*No travel/i })).toHaveAttribute('aria-pressed', 'true')
  await expect(forecast).toHaveValue('3')
  expect(heavier.recommendedRouteId).toBe(lighter.recommendedRouteId)
  expect(heavier.forecast).toEqual(lighter.forecast)
})

test('replays a later departure and keeps all alternatives when no route is eligible', async ({ page }) => {
  await page.getByRole('button', { name: 'Sample trip options' }).click()
  const replay = page.getByRole('region', { name: 'Sample trip settings' })
  await replay.getByRole('radio', { name: '8:00 PM', exact: true }).check()
  await expect(routeComparison(page).getByRole('button', { name: /Recommended.*US-2/ })).toBeVisible()
  await replay.getByRole('combobox', { name: 'Weather scenario' }).selectOption('no-safe-route')
  await expect(page.getByText('No route recommended', { exact: true }).first()).toBeVisible()
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(3)
  await expect(routeComparison(page).getByText('Recommended', { exact: true })).toHaveCount(0)
  await expect(routeComparison(page)).toContainText(/missing forecast|unknown/i)
})

test('shows mountain snow and lets a later departure miss passing rain', async ({ page }) => {
  await page.getByRole('button', { name: 'Sample trip options' }).click()
  const settings = page.getByRole('region', { name: 'Sample trip settings' })
  const scenario = settings.getByRole('combobox', { name: 'Weather scenario' })
  const checkpoints = page.getByRole('region', { name: 'ETA checkpoints' })

  await scenario.selectOption('mountain-snow')
  await expect(page.getByRole('heading', { name: 'US-2 recommended', exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Snow', exact: true })).toBeChecked()
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  const snowyPass = checkpoints.getByRole('region', { name: 'Mile 50 · Snoqualmie Pass' })
  await expect(snowyPass).toContainText('3.595 in/h')
  await expect(snowyPass).toContainText('>3.0 in/h snow')

  await scenario.selectOption('passing-rain')
  await expect(page.getByRole('heading', { name: 'I-90 / US-395 recommended', exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Rain', exact: true })).toBeChecked()
  await page.getByRole('button', { name: 'Select route A, I-90' }).press('Enter')
  await checkpoints.getByRole('button', { name: 'Show mile 150, Severe' }).click()
  const rainCheckpoint = checkpoints.getByRole('region', { name: /^Mile 150/ })
  await expect(rainCheckpoint).toContainText('0.557 in/h')
  await expect(rainCheckpoint).toContainText('0.50–1.00 in/h rain')

  const wind = page.getByRole('radio', { name: 'Wind', exact: true })
  await wind.press('Space')
  await expect(wind).toBeChecked()
  await settings.getByRole('radio', { name: '8:00 PM', exact: true }).check()
  await expect(page.getByRole('heading', { name: 'I-90 recommended', exact: true })).toBeVisible()
  await expect(wind).toBeChecked()
})

test('keeps the previous result through a failed job and retries the same inputs', async ({ page, request }) => {
  const sample = await (await request.get('/api/demo')).json() as Plan
  const live = { ...sample, mode: 'live', sample: undefined }
  const starts: unknown[] = []
  const first = 'a'.repeat(32)
  const second = 'b'.repeat(32)
  let retryStage = 'routing'
  await page.route('**/api/plans', route => {
    starts.push(route.request().postDataJSON())
    return route.fulfill({ status: 202, json: { id: starts.length === 1 ? first : second, status: 'routing' } })
  })
  await page.route(`**/api/plans/${first}`, route => route.fulfill({
    json: { id: first, status: 'failed', error: { code: 'routing_unavailable', message: 'The routing provider could not respond. Try again.' } },
  }))
  await page.route(`**/api/plans/${second}`, route => route.fulfill({
    json: { id: second, status: retryStage, ...(retryStage === 'complete' ? { plan: live } : {}) },
  }))
  await page.getByRole('button', { name: 'Compare live routes' }).click()
  await expect(page.getByRole('alert')).toContainText('The routing provider could not respond')
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(3)
  await expect(page.getByText('Sample data', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Retry same trip' }).click()
  await expect(page.getByText('Finding truck routes…')).toBeVisible()
  await expect(page.getByText('Showing the previous sample trip.')).toBeVisible()
  retryStage = 'weather'
  await expect(page.getByText('Fetching hourly weather…')).toBeVisible()
  retryStage = 'ranking'
  await expect(page.getByText('Comparing route risk…')).toBeVisible()
  retryStage = 'complete'
  await expect(page.getByText('Live forecast', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cancel planning' })).toBeHidden()
  expect(starts).toHaveLength(2)
  expect(starts[1]).toEqual(starts[0])
})

test('cancels an admitted job even when the start response arrives late', async ({ page }) => {
  const id = 'c'.repeat(32)
  let admit = () => {}
  const admission = new Promise<void>(resolve => { admit = resolve })
  await page.route('**/api/plans', async route => {
    await admission
    await route.fulfill({ status: 202, json: { id, status: 'routing' } })
  })
  await page.route(`**/api/plans/${id}`, route => route.fulfill({ json: { id, status: 'cancelled' } }))

  const start = page.waitForRequest(request => new URL(request.url()).pathname === '/api/plans' && request.method() === 'POST')
  await page.getByRole('button', { name: 'Compare live routes' }).click()
  await start
  await page.getByRole('button', { name: 'Cancel planning' }).click()
  await expect(page.getByText('Live planning canceled.')).toBeVisible()
  const deletion = page.waitForRequest(request => new URL(request.url()).pathname === `/api/plans/${id}` && request.method() === 'DELETE')
  admit()
  await deletion
  await expect(page.getByRole('button', { name: 'Compare live routes' })).toBeEnabled()
  await expect(page.getByText('Sample data', { exact: true })).toBeVisible()
})

test('shows a route count warning without offering an identical retry when two routes have complete weather', async ({ page, request }) => {
  const sample = await (await request.get('/api/demo')).json() as Plan
  const warning = 'The routing provider found 2 distinct truck routes within the trip limits.'
  const live = { ...sample, mode: 'live', sample: undefined, routes: sample.routes.slice(1), warnings: [warning] }
  const id = 'f'.repeat(32)
  await page.route('**/api/plans', route => route.fulfill({ status: 202, json: { id, status: 'routing' } }))
  await page.route(`**/api/plans/${id}`, route => route.fulfill({ json: { id, status: 'complete', plan: live } }))

  await page.getByRole('button', { name: 'Compare live routes' }).click()
  await expect(page.getByText('Live forecast', { exact: true })).toBeVisible()
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(2)
  await expect(page.getByText(warning, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry same trip' })).toBeHidden()
})

test('shows a single real alternative even when none of its forecast is present', async ({ page, request }) => {
  const sample = await (await request.get('/api/demo?scenario=no-safe-route')).json() as Plan
  const source = sample.routes[0]
  const route = {
    ...source,
    checkpoints: source.checkpoints.map(point => ({
      ...point, risk: 'unknown', weather: null, reason: 'Weather is unavailable at this checkpoint.',
    })),
    segments: source.segments.map(segment => ({ ...segment, risk: 'unknown' })),
    summary: {
      lowMi: 0, moderateMi: 0, highMi: 0, severeMi: 0, noTravelMi: 0,
      unknownMi: source.distanceMi, averageRisk: null, maxRisk: 'unknown',
    },
  }
  const live = {
    ...sample,
    mode: 'live',
    sample: undefined,
    routes: [route],
    forecast: { ...sample.forecast, frames: sample.forecast.frames.map(frame => ({
      ...frame, values: frame.values.map(() => null),
    })) },
    warnings: ['The routing provider found 1 distinct truck route within the trip limits.'],
  }
  const id = 'd'.repeat(32)
  await page.route('**/api/plans', route => route.fulfill({ status: 202, json: { id, status: 'routing' } }))
  await page.route(`**/api/plans/${id}`, route => route.fulfill({ json: { id, status: 'complete', plan: live } }))
  await page.getByRole('button', { name: 'Compare live routes' }).click()
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(1)
  await expect(page.getByRole('heading', { name: 'No route recommended' })).toBeVisible()
  await expect(page.getByText(/found 1 distinct truck route/)).toBeVisible()
  await expect(page.getByText('Forecast unavailable', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry same trip' })).toBeVisible()
})

test('explains the ranking with the actual severe-mile comparison', async ({ page }) => {
  await page.getByText('Ranking details', { exact: true }).click()
  const decidingRow = page.getByRole('row').filter({ hasText: 'Severe miles' })
  await expect(decidingRow.getByRole('cell', { name: '0 mi', exact: true })).toBeVisible()
  await expect(decidingRow.getByRole('cell', { name: '25 mi', exact: true })).toBeVisible()
  await expect(decidingRow).toContainText('Decides')
  const riskRow = page.getByRole('row').filter({ hasText: 'Weighted average risk' })
  await expect(riskRow.getByRole('cell')).toHaveText(['0.17', '0.60'])
  const timeRow = page.getByRole('row').filter({ hasText: 'Drive time' })
  await expect(timeRow.getByRole('cell')).toHaveText(['5h 13m', '6h 14m'])
})

test('shows the deciding difference when two drive times round to the same minute', async ({ page, request }) => {
  const sample = await (await request.get('/api/demo?scenario=passing-rain&departureOffsetHours=12')).json() as Plan
  const ranking = sample.ranking!
  const [winner, runnerUp] = ranking.eligibleRouteIds
  ranking.values[winner].durationMinutes = 282.9183
  ranking.values[runnerUp].durationMinutes = 282.9212
  const trip = { ...sample, mode: 'live', sample: undefined }
  const id = 'c'.repeat(32)
  await page.route('**/api/plans', route => route.fulfill({ status: 202, json: { id, status: 'routing' } }))
  await page.route(`**/api/plans/${id}`, route => route.fulfill({ json: { id, status: 'complete', plan: trip } }))

  await page.getByRole('button', { name: 'Compare live routes' }).click()
  const comparison = 'Wins on drive time with 282.918 min vs. 282.921 min'
  await expect(page.locator('.decision-copy')).toContainText(comparison)
  await expect(routeComparison(page).locator('.route-card.is-recommended')).toContainText(comparison)
  await page.getByText('Ranking details', { exact: true }).click()
  const timeRow = page.getByRole('row').filter({ hasText: 'Drive time' })
  await expect(timeRow).toContainText('Decides')
  await expect(timeRow.getByRole('cell')).toHaveText(['282.918 min', '282.921 min'])
})

test('the sample and expanded checkpoint controls pass automated accessibility checks', async ({ page }) => {
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await page.getByRole('button', { name: 'Sample trip options' }).click()
  await page.getByRole('button', { name: 'Map guide' }).click()
  await expect(page.getByRole('heading', { name: 'How to read the map' })).toBeVisible()
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(violations.map(issue => ({ rule: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([])
})

test.describe('touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('opens the sample controls next to their button on narrow screens', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'Sample trip options' })
    const settings = page.getByRole('region', { name: 'Sample trip settings' })
    await expect(trigger).toBeInViewport({ ratio: 1 })
    await trigger.tap()
    await expect(trigger).toBeInViewport({ ratio: 1 })
    await expect(settings.getByRole('combobox', { name: 'Weather scenario' })).toBeInViewport({ ratio: 1 })

    const button = await trigger.boundingBox()
    const panel = await settings.boundingBox()
    if (!button || !panel) throw new Error('Expected both the sample button and its settings panel to be visible')
    const panelGap = panel.y - (button.y + button.height)
    expect(panelGap).toBeGreaterThanOrEqual(0)
    expect(panelGap).toBeLessThan(button.height)
  })

  test('the decision and checkpoint evidence are reachable on a narrow touch viewport', async ({ page }) => {
    const inspect = page.getByRole('button', { name: 'Inspect affected stretch' })
    await expect(inspect).toBeInViewport()
    await inspect.tap()
    await expect(page.getByRole('region', { name: /ETA checkpoints/i })
      .getByRole('button', { name: /175.*No travel/i })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Show on forecast' }).tap()
    const corridor = page.getByRole('region', { name: 'Trip corridor' })
    await expect(corridor.getByRole('slider', { name: 'Corridor forecast' })).toBeInViewport({ ratio: 1 })
    await expect(corridor.getByRole('region', { name: 'Interactive trip map' })).toBeInViewport({ ratio: 0.5 })
    const alternate = page.getByRole('button', { name: 'Select route C, US-2' })
    await alternate.tap()
    await expect(alternate).toHaveAttribute('aria-pressed', 'true')
    await expect(routeComparison(page).locator('.route-card[aria-pressed="true"]')).toContainText('US-2')
    await corridor.getByText('Rain', { exact: true }).tap()
    await expect(corridor.getByRole('img', { name: /Rain scale/ })).toBeVisible()
    const tickBounds = await corridor.locator('.forecast-scale-ramp b').evaluateAll(ticks => ticks.map(tick => {
      const { left, right } = tick.getBoundingClientRect()
      return { left, right }
    }))
    for (let index = 1; index < tickBounds.length; index++) {
      expect(tickBounds[index].left).toBeGreaterThan(tickBounds[index - 1].right)
    }
    await corridor.getByRole('button', { name: 'Map guide' }).tap()
    const guide = corridor.locator('.map-guide')
    await expect(guide).toBeVisible()
    await expect(guide).toBeInViewport({ ratio: 1 })
    const guideBounds = await guide.boundingBox()
    expect(guideBounds?.width).toBeGreaterThan(280)
    const pageWidth = await page.locator('html').evaluate(element => ({
      viewport: element.clientWidth,
      content: element.scrollWidth,
    }))
    expect(pageWidth.content).toBeLessThanOrEqual(pageWidth.viewport)
  })
})

test('keeps evidence usable when the browser cannot render the map', async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (name: string, ...options: unknown[]) {
      if (name.includes('webgl')) return null
      return Reflect.apply(getContext, this, [name, ...options])
    } as typeof getContext
  })
  await page.reload()
  await expect(page.getByText('Map unavailable on this device.', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await expect(page.getByRole('region', { name: /ETA checkpoints/i })
    .getByRole('button', { name: /175.*No travel/i })).toHaveAttribute('aria-pressed', 'true')
})
