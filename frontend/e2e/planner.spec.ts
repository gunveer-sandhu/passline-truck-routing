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

test('renders forecast changes at both ends of the timeline without another API call', async ({ page }) => {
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
  await slider.press('End')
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
  await expect(page.getByRole('slider', { name: 'Corridor forecast' })).toHaveValue('3')
  await expect(page.getByText(/checkpoint ETA.*nearest map hour shown/i)).toBeVisible()
  await page.getByRole('radio', { name: 'Rain', exact: true }).press('Space')
  await expect(page.getByRole('img', { name: /Rain scale.*in\/h/ })).toBeVisible()
})

test('one pound changes the selected checkpoint without changing the forecast', async ({ page }) => {
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await page.getByRole('button', { name: 'Show on forecast' }).click()
  await page.getByRole('button', { name: 'Explore sample' }).click()
  const replay = page.getByRole('region', { name: 'Sample replay' })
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
  await page.getByRole('button', { name: 'Explore sample' }).click()
  const replay = page.getByRole('region', { name: 'Sample replay' })
  await replay.getByRole('radio', { name: '8:00 PM', exact: true }).check()
  await expect(routeComparison(page).getByRole('button', { name: /Recommended.*US-2/ })).toBeVisible()
  await replay.getByRole('combobox', { name: 'Sample scenario' }).selectOption('no-safe-route')
  await expect(page.getByText('No route recommended', { exact: true }).first()).toBeVisible()
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(3)
  await expect(routeComparison(page).getByText('Recommended', { exact: true })).toHaveCount(0)
  await expect(routeComparison(page)).toContainText(/missing forecast|unknown/i)
})

test('keeps the last comparison visible when a live trip request fails', async ({ page }) => {
  await page.route('**/api/plan', route => route.fulfill({
    status: 503,
    json: { error: { message: 'The routing provider could not respond. Try again.' } },
  }))
  await page.getByRole('button', { name: 'Compare live routes' }).click()
  await expect(page.getByRole('alert')).toContainText('The routing provider could not respond')
  await expect(routeComparison(page).locator('.route-card')).toHaveCount(3)
  await expect(page.getByText('Sample data', { exact: true })).toBeVisible()
})

test('the sample and expanded checkpoint controls pass automated accessibility checks', async ({ page }) => {
  await page.getByRole('button', { name: 'Inspect affected stretch' }).click()
  await page.getByRole('button', { name: 'Explore sample' }).click()
  await page.getByRole('button', { name: 'Map guide' }).click()
  await expect(page.getByRole('heading', { name: 'How to read the map' })).toBeVisible()
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(violations.map(issue => ({ rule: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([])
})

test.describe('touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('the decision and checkpoint evidence are reachable on a narrow touch viewport', async ({ page }) => {
    const inspect = page.getByRole('button', { name: 'Inspect affected stretch' })
    await expect(inspect).toBeInViewport()
    await inspect.tap()
    await expect(page.getByRole('region', { name: /ETA checkpoints/i })
      .getByRole('button', { name: /175.*No travel/i })).toHaveAttribute('aria-pressed', 'true')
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
