import { writeFile } from 'node:fs/promises'
import { it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as ToolMaxun from '@deepseek-ai/dsh-tool-maxun'
import { foldMaxunCorrelation } from '@deepseek-ai/dsh-tool-maxun'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

const root = new URL('../../../../../../', import.meta.url)
const baseUrl = (process.env.MAXUN_BASE_URL ?? 'http://127.0.0.1:8080/api').replace(/\/$/, '')
const apiKeyEnv = process.env.MAXUN_API_KEY_ENV ?? 'MAXUN_API_KEY'
const draftId = process.env.GOAL3_DRAFT_ID ?? '513fdb21-355c-4a13-b9c2-f591006cbfcf'
const robotId = process.env.GOAL3_ROBOT_ID ?? '0ece0b81-b73c-4265-9771-264abe0e9bf7'
const key = process.env[apiKeyEnv]

const sessions: Context[] = []
let callCounter = 0

async function mount(existing?: Session): Promise<{
  ctx: Context
  session: Session
  call: (name: string, args: unknown) => Promise<ToolExecutionResult>
}> {
  const ctx = new Context()
  sessions.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ToolMaxun, { baseUrl, apiKeyEnv, timeoutMs: 120_000 })
  const session = existing ?? ctx.sessions.create(SessionId(`goal3-live-${Date.now()}-${Math.random().toString(16).slice(2)}`))
  return {
    ctx,
    session,
    call: (name, args) => ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId(`goal3-live-call-${++callCounter}`),
      name,
      arguments: args,
      agent: { session } as never,
    }),
  }
}

function assertOk(
  result: ToolExecutionResult,
  operation: string,
): asserts result is ToolExecutionResult & { value: Record<string, unknown> } {
  if (result.isError) throw new Error(`${operation} failed: ${JSON.stringify(result)}`)
}

function assertError(result: ToolExecutionResult, operation: string, code: string): void {
  if (!result.isError || !JSON.stringify(result).includes(code)) {
    throw new Error(`${operation} did not return ${code}: ${JSON.stringify(result)}`)
  }
}

const runLive = process.env.GOAL3_LIVE === '1' ? it : it.skip

runLive('proves live correlation refresh, reconnect, degradation, and ownership', async () => {
  if (!key) throw new Error(`${apiKeyEnv} is required`)
  const first = await mount()
  let browserId: string | undefined
  let browserEpoch: number | undefined
  let draftEpoch: number | undefined
  let reclaimedDraftEpoch: number | undefined
  let draftClaimed = false
  let reclaimedDraftClaimed = false
  let second: Awaited<ReturnType<typeof mount>> | undefined
  try {
    const robotRequest = await fetch(`${baseUrl}/sdk/robots/${encodeURIComponent(robotId)}`, { headers: { 'x-api-key': key } })
    if (!robotRequest.ok) throw new Error(`durable robot lookup failed with HTTP ${robotRequest.status}`)
    const robotPayload = await robotRequest.json() as { data?: { recording?: unknown } }
    if (!robotPayload.data || robotPayload.data.recording === undefined) throw new Error('durable robot lookup returned no recording')

    const draftClaim = await first.call('maxun_claim_resource', { resource_type: 'draft', resource_id: draftId })
    assertOk(draftClaim, 'draft claim')
    draftEpoch = Number(draftClaim.value.epoch)
    draftClaimed = true
    second = await mount()
    const conflict = await second.call('maxun_claim_resource', { resource_type: 'draft', resource_id: draftId })
    assertError(conflict, 'second draft claim', 'claim_conflict')
    const releasedDraft = await first.call('maxun_release_resource', { resource_type: 'draft', resource_id: draftId, epoch: draftEpoch })
    assertOk(releasedDraft, 'first draft release')
    draftClaimed = false
    const reclaimedDraft = await second.call('maxun_claim_resource', { resource_type: 'draft', resource_id: draftId })
    assertOk(reclaimedDraft, 'second draft reclaim')
    reclaimedDraftEpoch = Number(reclaimedDraft.value.epoch)
    reclaimedDraftClaimed = true
    if (reclaimedDraftEpoch <= Number(draftEpoch)) throw new Error('draft claim epoch did not increase')
    const staleDraftRelease = await first.call('maxun_release_resource', { resource_type: 'draft', resource_id: draftId, epoch: draftEpoch })
    assertError(staleDraftRelease, 'stale draft release', 'claim_conflict')
    const releasedReclaimedDraft = await second.call('maxun_release_resource', { resource_type: 'draft', resource_id: draftId, epoch: reclaimedDraftEpoch })
    assertOk(releasedReclaimedDraft, 'second draft release')
    reclaimedDraftClaimed = false

    const created = await first.call('maxun_create_browser_session', {})
    assertOk(created, 'browser create')
    browserId = String(created.value.browser_session_id)
    browserEpoch = Number(created.value.epoch)
    const foreignRelease = await second.call('maxun_release_browser_session', { browser_session_id: browserId, epoch: browserEpoch })
    assertError(foreignRelease, 'second browser release', 'claim_conflict')
    const initialHealth = await first.call('maxun_get_browser_session', { browser_session_id: browserId })
    assertOk(initialHealth, 'initial browser health')

    const restored = Session.fromRestore(first.session.id, structuredClone(first.session.events), structuredClone(first.session.header))
    const refreshed = await mount(restored)
    const reconnectClaim = await refreshed.call('maxun_claim_resource', { resource_type: 'browser', resource_id: browserId })
    assertOk(reconnectClaim, 'reconnect browser claim')
    const reconnected = await refreshed.call('maxun_get_browser_session', { browser_session_id: browserId })
    assertOk(reconnected, 'reconnect browser health')

    const released = await refreshed.call('maxun_release_browser_session', { browser_session_id: browserId, epoch: browserEpoch })
    assertOk(released, 'browser release')
    const gone = await refreshed.call('maxun_get_browser_session', { browser_session_id: browserId })
    assertError(gone, 'gone browser health', 'resource_not_found')

    const state = foldMaxunCorrelation(refreshed.session.events)
    if (!state || state.browserStatus !== 'gone' || state.status !== 'degraded') {
      throw new Error(`unexpected final correlation: ${JSON.stringify(state)}`)
    }
    const projection = refreshed.ctx.sessionProjections.snapshot(refreshed.session).values.maxun
    if (!projection || projection.browserStatus !== 'gone' || projection.status !== 'degraded') {
      throw new Error(`unexpected projected correlation: ${JSON.stringify(projection)}`)
    }
    if (refreshed.session.deriveMessages().length !== 0) throw new Error('correlation events entered the model transcript')

    const serializedEvents = JSON.stringify(refreshed.session.events)
    for (const forbidden of [key, 'rrweb', 'mousemove', '<div', 'DOMMutation']) {
      if (serializedEvents.includes(forbidden)) throw new Error(`forbidden value persisted: ${forbidden === key ? 'credential' : forbidden}`)
    }

    const artifact = {
      fixture: 'deterministic catalog / ownership lifecycle',
      baseUrl,
      serviceInstanceId: state.serviceInstanceId,
      draftId,
      robotId,
      durableRobotVerified: true,
      firstSessionId: first.session.id,
      refreshedSessionId: refreshed.session.id,
      browserSessionId: browserId,
      browser: {
        initialStatus: initialHealth.value.status,
        reconnectClaimExisting: reconnectClaim.value.existing,
        reconnectedStatus: reconnected.value.browser_status,
        goneErrorCode: 'resource_not_found',
      },
      ownership: {
        conflictingSecondSession: true,
        conflictCode: 'claim_conflict',
        foreignBrowserReleaseBlocked: true,
        staleEpochBlocked: true,
        explicitRelease: true,
        epoch: browserEpoch,
        draftEpoch,
        reclaimedDraftEpoch,
      },
      projection: {
        coldRestored: true,
        finalBrowserStatus: state.browserStatus,
        finalLifecycleStatus: state.status,
        finalErrorCode: state.lastError?.code,
        durableDraftId: state.draftId,
        durableRobotId: robotId,
        modelMessages: refreshed.session.deriveMessages().length,
        persistedEventCount: refreshed.session.events.length,
        forbiddenTrafficPersisted: false,
        credentialPersisted: false,
      },
    }
    await writeFile(new URL('.local/evidence/goal3-live.json', root), `${JSON.stringify(artifact, null, 2)}\n`)
    console.log(`Goal 3 live lifecycle passed: service ${state.serviceInstanceId}, browser ${browserId}, cold restore and gone distinction verified.`)
  } finally {
    if (browserId && browserEpoch !== undefined) {
    // The normal path already released the browser. This fallback uses the
    // tool only when a failure interrupted before explicit release.
      try { await first.call('maxun_release_browser_session', { browser_session_id: browserId, epoch: browserEpoch }) } catch {}
    }
    if (draftClaimed && draftEpoch !== undefined) {
      try { await first.call('maxun_release_resource', { resource_type: 'draft', resource_id: draftId, epoch: draftEpoch }) } catch {}
    }
    if (reclaimedDraftClaimed && reclaimedDraftEpoch !== undefined) {
      try { await second?.call('maxun_release_resource', { resource_type: 'draft', resource_id: draftId, epoch: reclaimedDraftEpoch }) } catch {}
    }
    sessions.length = 0
  }
}, 300_000)
