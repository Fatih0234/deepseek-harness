import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as ToolMaxun from '@deepseek-ai/dsh-tool-maxun'
import { foldMaxunCorrelation } from '@deepseek-ai/dsh-tool-maxun'

const KEY = 'unit-maxun-secret'
const servers: ReturnType<typeof createServer>[] = []
let sessionCounter = 0

async function startMockMaxun(options: { unauthorized?: boolean } = {}): Promise<{
  baseUrl: string
  requests: { path: string; key: string | undefined; body: string }[]
}> {
  const requests: { path: string; key: string | undefined; body: string }[] = []
  const claims = new Map<string, { ownerSessionId: string; epoch: number }>()
  let browserGone = false
  let controlActor: 'agent' | 'human' = 'agent'
  let controlEpoch = 0
  const controlCommands = new Set<string>()
  const draft = {
    id: 'draft-1',
    name: 'Fixture Draft',
    url: 'http://fixture.test/page1.html',
    status: 'discovered',
    selectedListId: 'list-1',
    limit: 5,
    lists: [{ id: 'list-1', fields: [{ id: 'field-1', label: 'Product Name', samples: ['Aurora Headphones'], included: true }] }],
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const requestUrl = req.url ?? ''
      const path = new URL(requestUrl, 'http://mock.maxun').pathname
      const body = Buffer.concat(chunks).toString()
      requests.push({ path, key: req.headers['x-api-key'] as string | undefined, body })
      res.setHeader('content-type', 'application/json')
      if (options.unauthorized) {
        res.statusCode = 403
        res.end(JSON.stringify({ error: `bad credentials ${KEY}` }))
        return
      }
      const send = (payload: unknown, status = 200) => {
        res.statusCode = status
        res.end(JSON.stringify(payload))
      }
      const sendNoContent = () => {
        res.statusCode = 204
        res.end()
      }
      const requestBody = body ? JSON.parse(body) as Record<string, unknown> : {}
      if (path === '/sdk/correlation/claims' && req.method === 'POST') {
        const resourceType = String(requestBody.resourceType)
        const resourceId = String(requestBody.resourceId)
        const ownerSessionId = String(requestBody.ownerSessionId)
        const key = `${resourceType}:${resourceId}`
        const current = claims.get(key)
        if (current && current.ownerSessionId !== ownerSessionId) return send({ error: 'claim conflict', code: 'claim_conflict' }, 409)
        const claim = current ?? { ownerSessionId, epoch: 1 }
        claims.set(key, claim)
        return send({ success: true, data: { resourceType, resourceId, ...claim }, existing: Boolean(current) }, current ? 200 : 201)
      }
      if (path === '/sdk/correlation/claims' && req.method === 'DELETE') {
        claims.delete(`${String(requestBody.resourceType)}:${String(requestBody.resourceId)}`)
        return sendNoContent()
      }
      if (path === '/sdk/browser-sessions' && req.method === 'POST') {
        const ownerSessionId = String(requestBody.ownerSessionId)
        claims.set('browser:browser-1', { ownerSessionId, epoch: 1 })
        browserGone = false
        controlActor = 'agent'
        controlEpoch = 0
        controlCommands.clear()
        return send({ success: true, data: {
          browserSessionId: 'browser-1', serviceInstanceId: 'mock-maxun', browserStatus: 'active', status: 'ready',
          currentUrl: 'http://fixture.test/page1.html', ownerSessionId, epoch: 1,
        } }, 201)
      }
      if (path === '/sdk/browser-sessions/browser-1/control/acquire' && req.method === 'POST') {
        const actor = requestBody.actor === 'human' ? 'human' : 'agent'
        if (controlEpoch === 0 || actor !== controlActor) controlEpoch += 1
        controlActor = actor
        return send({ success: true, data: {
          browserSessionId: 'browser-1', ownerSessionId: String(requestBody.ownerSessionId), actor,
          controlEpoch, active: true, expiresAt: new Date(Date.now() + 60_000).toISOString(),
          currentUrl: 'http://fixture.test/page1.html', browserStatus: 'active', streamUrl: 'http://mock.maxun',
          capability: 'control-capability',
        } })
      }
      if (path === '/sdk/browser-sessions/browser-1/control/command' && req.method === 'POST') {
        if (Number(requestBody.controlEpoch) !== controlEpoch || requestBody.actor !== controlActor) return send({ error: 'stale', code: 'stale_control' }, 409)
        const commandId = String(requestBody.commandId)
        if (controlCommands.has(commandId)) return send({ error: 'replay', code: 'command_replay' }, 409)
        controlCommands.add(commandId)
        return send({ success: true, data: {
          commandId, applied: true, recorded: requestBody.mode === 'record', browserStatus: 'active',
          currentUrl: 'http://fixture.test/page1.html', controlEpoch, observationEpoch: controlEpoch, observedAt: Date.now(),
        } })
      }
      if (path === '/sdk/browser-sessions/browser-1/control/release' && req.method === 'POST') {
        controlEpoch += 1
        return send({ success: true, data: { controlEpoch } })
      }
      if (path === '/sdk/browser-sessions/browser-1' && req.method === 'GET') {
        if (browserGone) return send({ error: 'Browser session not found', code: 'resource_not_found' }, 404)
        return send({ success: true, data: {
          browserSessionId: 'browser-1', serviceInstanceId: 'mock-maxun', browserStatus: 'active', status: 'ready',
          currentUrl: 'http://fixture.test/page1.html',
        } })
      }
      if (path === '/sdk/browser-sessions/browser-1' && req.method === 'DELETE') {
        browserGone = true
        claims.delete('browser:browser-1')
        return sendNoContent()
      }
      if (path === '/sdk/recorder/drafts') return send({ success: true, data: draft }, 201)
      if (path === '/sdk/recorder/drafts/draft-1' && req.method === 'GET') return send({ success: true, data: draft })
      if (path === '/sdk/recorder/drafts/draft-1/select-list') return send({ success: true, data: draft })
      if (path === '/sdk/recorder/drafts/draft-1/fields') return send({ success: true, data: draft })
      if (path === '/sdk/recorder/drafts/draft-1/options') return send({ success: true, data: draft })
      if (path === '/sdk/recorder/drafts/draft-1/preview') {
        return send({ success: true, data: { rows: [{ 'Product Name': 'Aurora Headphones' }], diagnostics: [], pagesVisited: 2, truncated: false } })
      }
      if (path === '/sdk/recorder/drafts/draft-1/validate') {
        return send({ success: true, data: { valid: true, scope: 'multi-page', diagnostics: [], coverage: { 'Product Name': 1 }, pagesVisited: 2 } })
      }
      if (path === '/sdk/recorder/drafts/draft-1/compile') {
        return send({ success: true, existing: false, data: { draftId: 'draft-1', robotId: 'robot-1', name: 'Fixture Robot', url: draft.url, fields: ['Product Name'], pagination: { type: 'clickNext' }, limit: 5 } }, 201)
      }
      if (path === '/sdk/robots/robot-1/execute') {
        return send({ data: { runId: 'run-1', status: 'success', data: { listData: [{ 'Product Name': 'Aurora Headphones' }] } } })
      }
      send({ error: 'not found' }, 404)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests }
}

async function mount(baseUrl: string, apiKeyEnv = 'UNIT_MAXUN_KEY', withSession = false, restoredSession?: Session): Promise<{
  ctx: Context
  session: import('@deepseek-ai/dsh-session').Session | undefined
  call: (name: string, args: unknown) => Promise<ToolExecutionResult>
}> {
  const ctx = new Context()
  let session: import('@deepseek-ai/dsh-session').Session | undefined
  if (withSession) {
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    session = restoredSession ?? ctx.sessions.create(SessionId(`maxun-test-session-${++sessionCounter}`))
  }
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ToolMaxun, { baseUrl, apiKeyEnv, timeoutMs: 5_000 })
  let counter = 0
  return {
    ctx,
    session,
    call: (name, args) => ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId(`maxun-test-${++counter}`),
      name,
      arguments: args,
      ...(session ? { agent: { session } as never } : {}),
    }),
  }
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
  delete process.env.UNIT_MAXUN_KEY
})

describe('Maxun semantic Recorder Draft tools', () => {
  it('steers an opaque draft from discovery through compile and normal execution', async () => {
    process.env.UNIT_MAXUN_KEY = KEY
    const mock = await startMockMaxun()
    const mounted = await mount(mock.baseUrl, 'UNIT_MAXUN_KEY', true)
    const { call } = mounted

    const created = await call('maxun_create_recorder_draft', {
      url: 'http://fixture.test/page1.html',
      description: 'Get product name; follow pagination.',
    })
    expect(created.isError).toBe(false)
    expect(created.value).toMatchObject({ draft_id: 'draft-1', data: { id: 'draft-1' } })

    const selected = await call('maxun_select_list_candidate', {
      draft_id: 'draft-1', list_candidate_id: 'list-1', limit: 5,
    })
    expect(selected.isError).toBe(false)

    const renamed = await call('maxun_update_draft_field', {
      draft_id: 'draft-1', field_id: 'field-1', action: 'rename', name: 'product_name',
    })
    expect(renamed.isError).toBe(false)

    const preview = await call('maxun_preview_recorder_draft', { draft_id: 'draft-1', follow_pagination: true, limit: 5 })
    expect(preview.value).toMatchObject({ draft_id: 'draft-1', pages_visited: 2, rows: [{ 'Product Name': 'Aurora Headphones' }] })

    const validation = await call('maxun_validate_recorder_draft', { draft_id: 'draft-1', scope: 'multi-page' })
    expect(validation.value).toMatchObject({ draft_id: 'draft-1', valid: true, scope: 'multi-page' })

    const compiled = await call('maxun_compile_recorder_draft', { draft_id: 'draft-1', robot_name: 'Fixture Robot' })
    expect(compiled.value).toMatchObject({ draft_id: 'draft-1', robot_id: 'robot-1', limit: 5 })

    const run = await call('maxun_run_robot', { robot_id: 'robot-1' })
    expect(run.value).toEqual({ runId: 'run-1', status: 'success', rows: [{ 'Product Name': 'Aurora Headphones' }] })
    expect(mock.requests.map(request => request.path)).toEqual([
      '/sdk/recorder/drafts',
      '/sdk/recorder/drafts/draft-1/select-list',
      '/sdk/recorder/drafts/draft-1/fields',
      '/sdk/recorder/drafts/draft-1/preview',
      '/sdk/recorder/drafts/draft-1/validate',
      '/sdk/recorder/drafts/draft-1/compile',
      '/sdk/robots/robot-1/execute',
    ])
    expect(mock.requests.every(request => request.key === KEY)).toBe(true)
    expect(JSON.stringify(created)).not.toContain(KEY)
    expect(JSON.stringify(run)).not.toContain(KEY)
    expect(foldMaxunCorrelation(mounted.session!.events)).toMatchObject({
      serviceInstanceId: mock.baseUrl,
      draftId: 'draft-1',
      robotId: 'robot-1',
      runId: 'run-1',
      status: 'completed',
      ownerSessionId: mounted.session!.id,
    })
    expect(mounted.ctx.sessionProjections.snapshot(mounted.session!).values.maxun).toMatchObject({
      runId: 'run-1', status: 'completed',
    })
  })

  it('requires explicit durable ownership, detects conflicts, and records browser loss without telemetry', async () => {
    process.env.UNIT_MAXUN_KEY = KEY
    const mock = await startMockMaxun()
    const first = await mount(mock.baseUrl, 'UNIT_MAXUN_KEY', true)
    const firstClaim = await first.call('maxun_claim_resource', { resource_type: 'draft', resource_id: 'draft-1' })
    expect(firstClaim.isError).toBe(false)
    expect(firstClaim.value).toMatchObject({ resource_type: 'draft', resource_id: 'draft-1', epoch: 1 })

    const second = await mount(mock.baseUrl, 'UNIT_MAXUN_KEY', true)
    const conflict = await second.call('maxun_claim_resource', { resource_type: 'draft', resource_id: 'draft-1' })
    expect(conflict.isError).toBe(true)
    expect(JSON.stringify(conflict)).toContain('claim_conflict')

    const browser = await first.call('maxun_create_browser_session', {})
    expect(browser.isError).toBe(false)
    expect(browser.value).toMatchObject({ browser_session_id: 'browser-1', browser_status: 'active', epoch: 1 })

    const restored = Session.fromRestore(first.session!.id, structuredClone(first.session!.events), structuredClone(first.session!.header))
    const refreshed = await mount(mock.baseUrl, 'UNIT_MAXUN_KEY', true, restored)
    const reclaimed = await refreshed.call('maxun_claim_resource', { resource_type: 'browser', resource_id: 'browser-1' })
    expect(reclaimed.value).toMatchObject({ resource_type: 'browser', resource_id: 'browser-1', existing: true, epoch: 1 })
    const browserCheck = await refreshed.call('maxun_get_browser_session', { browser_session_id: 'browser-1' })
    expect(browserCheck.value).toMatchObject({ browser_session_id: 'browser-1', browser_status: 'active' })
    const release = await refreshed.call('maxun_release_browser_session', { browser_session_id: 'browser-1', epoch: 1 })
    expect(release.value).toEqual({ released: true })
    const gone = await refreshed.call('maxun_get_browser_session', { browser_session_id: 'browser-1' })
    expect(gone.isError).toBe(true)

    const correlation = foldMaxunCorrelation(refreshed.session!.events)
    expect(correlation).toMatchObject({ browserSessionId: 'browser-1', browserStatus: 'gone', status: 'degraded' })
    expect(refreshed.ctx.sessionProjections.snapshot(refreshed.session!).values.maxun).toMatchObject({ browserStatus: 'gone', status: 'degraded' })
    expect(refreshed.session!.deriveMessages()).toEqual([])
    const persisted = JSON.stringify(refreshed.session!.events)
    expect(persisted).not.toContain('rrweb')
    expect(persisted).not.toContain('<div')
    expect(persisted).not.toContain('mousemove')
  })

  it('keeps browser control epoch-bound and records only compact observations', async () => {
    process.env.UNIT_MAXUN_KEY = KEY
    const mock = await startMockMaxun()
    const mounted = await mount(mock.baseUrl, 'UNIT_MAXUN_KEY', true)
    const acquired = await mounted.call('maxun_acquire_browser_control', { browser_session_id: 'browser-1' })
    expect(acquired.value).toMatchObject({ browser_session_id: 'browser-1', actor: 'agent', control_epoch: 1 })

    const command = await mounted.call('maxun_browser_control', {
      browser_session_id: 'browser-1', control_epoch: 1, command_id: 'command-1', kind: 'refresh', mode: 'assist',
    })
    expect(command.value).toMatchObject({ command_id: 'command-1', applied: true, recorded: false, control_epoch: 1 })

    const replay = await mounted.call('maxun_browser_control', {
      browser_session_id: 'browser-1', control_epoch: 1, command_id: 'command-1', kind: 'refresh', mode: 'assist',
    })
    expect(replay.isError).toBe(true)
    expect(JSON.stringify(replay)).toContain('command_replay')

    const released = await mounted.call('maxun_release_browser_control', {
      browser_session_id: 'browser-1', control_epoch: 1, actor: 'agent',
    })
    expect(released.value).toMatchObject({ released: true, control_epoch: 2 })
    const state = foldMaxunCorrelation(mounted.session!.events)
    expect(state).toMatchObject({ browserSessionId: 'browser-1', controlActor: 'agent', controlEpoch: 2, observationEpoch: 2 })
    expect(JSON.stringify(mounted.session!.events)).not.toContain('command-1')
  })

  it('does not echo the host key when Maxun rejects authentication', async () => {
    process.env.UNIT_MAXUN_KEY = KEY
    const mock = await startMockMaxun({ unauthorized: true })
    const { call } = await mount(mock.baseUrl)
    const result = await call('maxun_create_recorder_draft', { url: 'http://fixture.test' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(JSON.stringify(result)).toContain('authentication failed')
  })
})
