// Goal 4 live browser details acceptance: a real Maxun claim is projected into
// a cold Harness session, then the shipped web bundles connect to the ephemeral
// Socket.IO stream and screenshot fallback without exposing the API key.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type {} from '@deepseek-ai/dsh-tool-maxun'
import {
  launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const MAXUN_BASE = (process.env.MAXUN_BASE_URL ?? '').replace(/\/$/, '')
const MAXUN_API_KEY = process.env.MAXUN_API_KEY
const OWNER_SESSION_ID = 'goal4-browser-ui-e2e'
const SESSION_ID = OWNER_SESSION_ID
const enabled = MAXUN_BASE.length > 0 && typeof MAXUN_API_KEY === 'string' && MAXUN_API_KEY.length > 0

type JsonRecord = Record<string, unknown>

async function maxunJson(path: string, init: RequestInit = {}): Promise<JsonRecord> {
  if (!MAXUN_API_KEY) throw new Error('MAXUN_API_KEY is required for Goal 4 live web acceptance')
  const headers = new Headers(init.headers)
  headers.set('x-api-key', MAXUN_API_KEY)
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  const response = await fetch(`${MAXUN_BASE}${path}`, { ...init, headers })
  if (!response.ok) throw new Error(`Maxun ${init.method ?? 'GET'} ${path} failed: ${response.status}`)
  return response.status === 204 ? {} : await response.json() as JsonRecord
}

function correlationSeed(browserSessionId: string, epoch: number): string {
  const state = {
    version: 1,
    serviceInstanceId: 'goal4-ui-maxun',
    ownerSessionId: OWNER_SESSION_ID,
    ownerEpoch: epoch,
    browserSessionId,
    browserStatus: 'active',
    status: 'draft-ready',
    url: 'http://172.21.0.1:4173/page1.html',
    updatedAt: Date.now(),
  }
  return [
    JSON.stringify({ type: 'session', version: 0, id: SESSION_ID, createdAt: Date.now() - 60_000 }),
    JSON.stringify({ type: 'maxun/correlation', seq: 0, time: Date.now() - 3_000, data: { version: 1, state } }),
    JSON.stringify({
      type: 'turn/start', seq: 1, time: Date.now() - 2_000,
      data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user', rpcId: 'goal4-ui' } } },
    }),
    JSON.stringify({ type: 'turn/end', seq: 2, time: Date.now() - 1_000, data: { turn: 1, reason: { kind: 'completed' } } }),
    '',
  ].join('\n')
}

describe.skipIf(!enabled)('web e2e: Goal 4 Maxun browser details', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let browserSessionId: string | undefined
  let epoch: number | undefined
  let overlayDir: string | undefined

  beforeAll(async () => {
    overlayDir = await mkdtemp(join(tmpdir(), 'dsh-goal4-overlay-'))
    const overlayPath = join(overlayDir, 'maxun-browser.yml')
    await writeFile(overlayPath, [
      '- insert:',
      '    - id: maxun-tools',
      "      name: '@deepseek-ai/dsh-tool-maxun'",
      '    - id: maxun-browser-ui',
      "      name: '@deepseek-ai/dsh-client-ui-maxun'",
      '',
    ].join('\n'))
    scaffold = await launchWebScaffold({ extraOverlayPath: overlayPath })
    const created = await maxunJson('/sdk/browser-sessions', {
      method: 'POST',
      body: JSON.stringify({ ownerSessionId: OWNER_SESSION_ID }),
    })
    const data = created.data as JsonRecord
    browserSessionId = String(data.browserSessionId)
    epoch = Number(data.epoch)
    await seedSession(scaffold, correlationSeed(browserSessionId, epoch), SESSION_ID)

    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' })
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    if (browserSessionId !== undefined && epoch !== undefined) {
      await maxunJson(`/sdk/browser-sessions/${encodeURIComponent(browserSessionId)}`, {
        method: 'DELETE',
        body: JSON.stringify({ ownerSessionId: OWNER_SESSION_ID, epoch }),
      }).catch(() => undefined)
    }
    await scaffold?.close()
    if (overlayDir !== undefined) await rm(overlayDir, { recursive: true, force: true })
  })

  it('renders, streams, falls back to screenshot, resizes, and reconnects after reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'goal4-browser-details'))
    const group = page.locator('[role="treeitem"]').first()
    await group.waitFor({ timeout: 20_000 })
    await group.click()
    const session = page.locator('[role="treeitem"]').nth(1)
    await session.waitFor({ timeout: 10_000 })
    await session.click()

    const dock = page.locator('[data-maxun-browser-dock]')
    await dock.waitFor({ timeout: 20_000 })
    await dock.getByRole('button', { name: 'Open browser view' }).click()

    const details = page.locator('[data-maxun-browser-details]')
    await details.waitFor({ timeout: 10_000 })
    await page.waitForTimeout(3_000)
    await expect.poll(() => details.getAttribute('data-stream-state'), { timeout: 60_000 }).toBe('active')
    await expect.poll(() => details.locator('[data-maxun-replayer-root]').evaluate(element => element.innerHTML.length), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(Number(await details.getAttribute('data-event-count'))).toBeGreaterThan(0)
    expect(await details.getAttribute('data-has-replayer')).toBe('true')

    const frame = page.locator('div[style*="grid-template-columns"]')
    const detailsWidth = () => frame.evaluate((element) => {
      const tracks = getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/)
      return Number.parseFloat(tracks.at(-1) ?? '0')
    })
    const beforeWidth = await detailsWidth()
    const handle = page.locator('[data-side="details"]')
    const box = await handle.boundingBox()
    if (box === null) throw new Error('details resize handle is not visible')
    await page.mouse.move(box.x + box.width / 2, box.y + 20)
    await page.mouse.down()
    await page.mouse.move(box.x - 80, box.y + 20)
    await page.mouse.up()
    await expect.poll(detailsWidth, { timeout: 5_000 }).toBeGreaterThan(beforeWidth + 20)

    await details.getByRole('button', { name: 'Use screenshot fallback' }).click()
    await expect.poll(() => details.locator('[data-maxun-screenshot]').count(), { timeout: 30_000 }).toBe(1)

    await details.getByRole('button', { name: 'Take control' }).click()
    await expect.poll(() => details.getByRole('button', { name: 'Return to agent' }).count(), { timeout: 20_000 }).toBe(1)
    await details.getByRole('button', { name: 'Return to agent' }).click()
    await expect.poll(() => details.getByRole('button', { name: 'Take control' }).count(), { timeout: 20_000 }).toBe(1)

    const urls = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name))
    expect(urls.some(url => url.includes('MAXUN_API_KEY'))).toBe(false)
    expect(urls.some(url => url.includes('x-api-key'))).toBe(false)

    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    const reloadedDock = page.locator('[data-maxun-browser-dock]')
    if (await reloadedDock.count() === 0) {
      await page.locator('[role="treeitem"]').first().click()
      await page.locator('[role="treeitem"]').nth(1).click()
    }
    await reloadedDock.waitFor({ timeout: 20_000 })
    await reloadedDock.getByRole('button', { name: 'Open browser view' }).click()
    const reloadedDetails = page.locator('[data-maxun-browser-details]')
    await expect.poll(() => reloadedDetails.getAttribute('data-stream-state'), { timeout: 60_000 }).toBe('active')
    await expect.poll(() => reloadedDetails.locator('[data-maxun-replayer-root]').evaluate(element => element.innerHTML.length), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(Number(await reloadedDetails.getAttribute('data-event-count'))).toBeGreaterThan(0)
    expect(await reloadedDetails.getAttribute('data-has-replayer')).toBe('true')

    const history = await fetch(`${scaffold.baseUrl}/api/session.history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'goal4-history', method: 'session.history',
        payload: { sessionId: SESSION_ID },
      }),
    })
    expect(history.ok).toBe(true)
    const historyText = await history.text()
    expect(historyText).not.toContain('rrweb-event')
    expect(historyText).not.toContain('data:image/')
    expect(historyText).not.toContain('mouse')
    expect(historyText).not.toContain('MAXUN_API_KEY')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 180_000)
})
