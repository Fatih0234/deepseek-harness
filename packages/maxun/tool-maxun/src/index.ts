/**
 * Host-side semantic tools over a separately deployed Maxun Recorder Draft service.
 * Maxun credentials are resolved from the Harness process environment and are
 * never part of a tool schema or model-visible result.
 * @module @deepseek-ai/dsh-tool-maxun
 */

import type { Context } from '@deepseek-ai/cordis'
import { Buffer } from 'node:buffer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import type {
  MaxunCorrelation,
  MaxunErrorSummary,
  MaxunValidationSummary,
} from './correlation.ts'
import { foldMaxunCorrelation, maxunCorrelationProjection, MAXUN_CORRELATION_VERSION, sanitizeCorrelationUrl } from './correlation.ts'
import type {} from '@deepseek-ai/dsh-session-projection'

export type * from './correlation.ts'
export {
  applyMaxunCorrelationProjection,
  foldMaxunCorrelation,
  MAXUN_CORRELATION_VERSION,
  maxunCorrelationProjection,
  sanitizeCorrelationUrl,
} from './correlation.ts'

export const name = 'tool-maxun'
export const inject = ['tools', 'systemPrompt']

const DEFAULT_BASE_URL = 'http://127.0.0.1:8080/api'
const DEFAULT_API_KEY_ENV = 'MAXUN_API_KEY'
const DEFAULT_TIMEOUT_MS = 600_000

export interface Config {
  baseUrl?: string
  apiKeyEnv?: string
  serviceInstanceId?: string
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  baseUrl: z.string(),
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV),
  serviceInstanceId: z.string().default(''),
  timeoutMs: z.number().step(1).min(1).default(DEFAULT_TIMEOUT_MS),
})

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
type JsonRecord = Record<string, JsonValue>
type DraftBody = { draft_id: string; data: JsonRecord }
type PreviewBody = {
  draft_id: string
  rows: JsonRecord[]
  diagnostics: JsonRecord[]
  pages_visited: number
  truncated: boolean
}
type ValidationBody = {
  draft_id: string
  valid: boolean
  scope: string
  diagnostics: JsonRecord[]
  coverage: JsonRecord
  pages_visited: number
}
type CompileBody = {
  draft_id: string
  robot_id: string
  name: string
  url: string
  fields: string[]
  pagination: JsonRecord
  limit: number | null
  existing: boolean
}
type RunResult = { runId: string; status: string; rows: JsonRecord[] }
type ResourceClaim = {
  resourceType: 'draft' | 'browser'
  resourceId: string
  ownerSessionId: string
  epoch: number
  existing: boolean
  serviceInstanceId?: string
}
type BrowserSession = {
  browserSessionId: string
  serviceInstanceId: string
  browserStatus: 'active' | 'gone'
  status: 'reserved' | 'initializing' | 'ready' | 'failed'
  currentUrl?: string | null
  ownerSessionId?: string
  epoch?: number
}

export type MaxunBrowserStreamCapability = {
  capability: string
  expiresAt: string
  streamUrl: string
  serviceInstanceId: string
  browserSessionId: string
  ownerSessionId: string
  epoch: number
}

export type MaxunControlActor = 'agent' | 'human'
export type MaxunControlMode = 'assist' | 'record'
export type MaxunControlKind = 'click' | 'key' | 'type' | 'navigate' | 'scroll' | 'refresh' | 'pause' | 'resume' | 'step' | 'abort'

export type MaxunBrowserControlCapability = {
  capability: string
  expiresAt: string
  streamUrl: string
  serviceInstanceId: string
  browserSessionId: string
  ownerSessionId: string
  actor: MaxunControlActor
  controlEpoch: number
  observationEpoch: number
  observationReady: boolean
}

export type MaxunControlResult = {
  commandId: string
  applied: boolean
  recorded: boolean
  browserStatus: 'active' | 'gone'
  currentUrl: string | null
  controlEpoch: number
  observationEpoch: number
  observedAt: number
}

const DRAFT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    draft_id: { type: 'string', required: true },
    data: { type: 'object', required: true, additionalProperties: true },
  },
} as const

const PREVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    draft_id: { type: 'string', required: true },
    rows: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    diagnostics: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    pages_visited: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
  },
} as const

const VALIDATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    draft_id: { type: 'string', required: true },
    valid: { type: 'boolean', required: true },
    scope: { type: 'string', required: true },
    diagnostics: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    coverage: { type: 'object', required: true, additionalProperties: true },
    pages_visited: { type: 'integer', required: true },
  },
} as const

const COMPILE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    draft_id: { type: 'string', required: true },
    robot_id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    url: { type: 'string', required: true },
    fields: { type: 'array', required: true, items: { type: 'string' } },
    pagination: { type: 'object', required: true, additionalProperties: true },
    limit: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
    existing: { type: 'boolean', required: true },
  },
} as const

const RUN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    runId: { type: 'string', required: true },
    status: { type: 'string', required: true },
    rows: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
  },
} as const

const CLAIM_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    resource_type: { type: 'string', required: true },
    resource_id: { type: 'string', required: true },
    owner_session_id: { type: 'string', required: true },
    epoch: { type: 'integer', required: true },
    existing: { type: 'boolean', required: true },
  },
} as const

const BROWSER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    browser_session_id: { type: 'string', required: true },
    service_instance_id: { type: 'string', required: true },
    browser_status: { type: 'string', required: true },
    status: { type: 'string', required: true },
    current_url: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    owner_session_id: { type: 'string' },
    epoch: { type: 'integer' },
  },
} as const

const CONTROL_LEASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    browser_session_id: { type: 'string', required: true },
    owner_session_id: { type: 'string', required: true },
    actor: { type: 'string', required: true },
    control_epoch: { type: 'integer', required: true },
    expires_at: { type: 'string', required: true },
    current_url: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    browser_status: { type: 'string', required: true },
    observation_epoch: { type: 'integer', required: true },
    observation_ready: { type: 'boolean', required: true },
  },
} as const

const CONTROL_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command_id: { type: 'string', required: true },
    applied: { type: 'boolean', required: true },
    recorded: { type: 'boolean', required: true },
    browser_status: { type: 'string', required: true },
    current_url: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    control_epoch: { type: 'integer', required: true },
    observation_epoch: { type: 'integer', required: true },
    observed_at: { type: 'integer', required: true },
  },
} as const

function jsonText(value: unknown): string {
  return JSON.stringify(value)
}

function renderJson(_args: unknown, value: unknown) {
  return [{ type: 'text' as const, text: jsonText(value) }]
}

function assertNonEmpty(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${field} must be a non-empty string`)
  return trimmed
}

const SAFE_AGENT_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

export class MaxunClient {
  public constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly timeoutMs: number,
    public serviceInstanceId: string,
  ) {}

  private async request(path: string, init: RequestInit, signal: AbortSignal, allowedStatuses: number[] = []): Promise<JsonRecord> {
    const headers = new Headers(init.headers)
    headers.set('content-type', 'application/json')
    if (this.apiKey) headers.set('x-api-key', this.apiKey)

    const timeout = AbortSignal.timeout(this.timeoutMs)
    const requestSignal = AbortSignal.any([signal, timeout])
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}${path}`, { ...init, headers, signal: requestSignal })
    } catch (error) {
      if (signal.aborted) throw new Error('Maxun request cancelled')
      if (error instanceof Error && error.name === 'TimeoutError') throw new Error('Maxun request timed out')
      throw new Error('Maxun service is unavailable')
    }

    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (!response.ok && !allowedStatuses.includes(response.status)) {
      const record = body && typeof body === 'object' ? body as JsonRecord : {}
      const rawDetail = typeof record.code === 'string'
        ? record.code
        : typeof record.error === 'string' ? record.error : `HTTP ${response.status}`
      const detail = this.apiKey ? rawDetail.split(this.apiKey).join('[redacted]') : rawDetail
      if (response.status === 401 || response.status === 403) throw new Error('Maxun authentication failed')
      throw new Error(`Maxun request failed: ${detail}`)
    }
    if (response.status === 204) return { success: true }
    if (!body || typeof body !== 'object') throw new Error('Maxun returned an invalid response')
    const record = body as JsonRecord
    const nested = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? record.data as JsonRecord
      : undefined
    const serviceInstanceId = typeof record.serviceInstanceId === 'string'
      ? record.serviceInstanceId
      : typeof nested?.serviceInstanceId === 'string' ? nested.serviceInstanceId : undefined
    if (serviceInstanceId?.trim()) this.serviceInstanceId = serviceInstanceId.trim()
    return record
  }

  private post(path: string, body: JsonRecord, signal: AbortSignal, allowedStatuses: number[] = []): Promise<JsonRecord> {
    return this.request(path, { method: 'POST', body: JSON.stringify(body) }, signal, allowedStatuses)
  }

  private delete(path: string, body: JsonRecord, signal: AbortSignal): Promise<JsonRecord> {
    return this.request(path, { method: 'DELETE', body: JSON.stringify(body) }, signal)
  }

  public claimResource(args: { resourceType: 'draft' | 'browser'; resourceId: string; ownerSessionId: string }, signal: AbortSignal) {
    return this.post('/sdk/correlation/claims', args as unknown as JsonRecord, signal)
  }

  public releaseResource(args: { resourceType: 'draft' | 'browser'; resourceId: string; ownerSessionId: string; epoch: number }, signal: AbortSignal) {
    return this.delete('/sdk/correlation/claims', args as unknown as JsonRecord, signal)
  }

  public createBrowserSession(ownerSessionId: string, signal: AbortSignal) {
    return this.post('/sdk/browser-sessions', { ownerSessionId }, signal)
  }

  public getBrowserSession(browserSessionId: string, ownerSessionId: string, signal: AbortSignal) {
    const query = new URLSearchParams({ ownerSessionId }).toString()
    return this.request(`/sdk/browser-sessions/${encodeURIComponent(browserSessionId)}?${query}`, { method: 'GET' }, signal, [404])
  }

  public deleteBrowserSession(args: { browserSessionId: string; ownerSessionId: string; epoch: number }, signal: AbortSignal) {
    return this.delete(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}`, {
      ownerSessionId: args.ownerSessionId,
      epoch: args.epoch,
    }, signal)
  }

  public getBrowserStreamCapability(args: { browserSessionId: string; ownerSessionId: string; epoch: number }, signal: AbortSignal) {
    return this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/stream-capability`, {
      ownerSessionId: args.ownerSessionId,
      epoch: args.epoch,
    }, signal)
  }

  public getBrowserControlCapability(
    args: { browserSessionId: string; ownerSessionId: string; actor: MaxunControlActor },
    signal: AbortSignal,
  ) {
    return this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/acquire`, {
      ownerSessionId: args.ownerSessionId,
      actor: args.actor,
    }, signal)
  }

  public acknowledgeBrowserObservation(
    args: { browserSessionId: string; ownerSessionId: string; controlEpoch: number },
    signal: AbortSignal,
  ) {
    return this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/observation/ack`, {
      ownerSessionId: args.ownerSessionId,
      actor: 'agent',
      controlEpoch: args.controlEpoch,
    }, signal)
  }

  public heartbeatBrowserControl(
    args: { browserSessionId: string; ownerSessionId: string; actor: MaxunControlActor; controlEpoch: number },
    signal: AbortSignal,
  ) {
    return this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/heartbeat`, args as unknown as JsonRecord, signal)
  }

  public releaseBrowserControl(
    args: { browserSessionId: string; ownerSessionId: string; actor: MaxunControlActor; controlEpoch: number },
    signal: AbortSignal,
  ) {
    return this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/release`, args as unknown as JsonRecord, signal)
  }

  public getBrowserControlCommandStatus(
    args: {
      browserSessionId: string
      ownerSessionId: string
      actor: MaxunControlActor
      controlEpoch: number
      commandId: string
    },
    signal: AbortSignal,
  ) {
    const query = new URLSearchParams({
      ownerSessionId: args.ownerSessionId,
      actor: args.actor,
      controlEpoch: String(args.controlEpoch),
    }).toString()
    return this.request(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/command/${encodeURIComponent(args.commandId)}?${query}`, { method: 'GET' }, signal)
  }

  public async cancelBrowserControl(args: {
    browserSessionId: string
    ownerSessionId: string
    actor: MaxunControlActor
    controlEpoch: number
    commandId: string
  }): Promise<void> {
    const controller = new AbortController()
    await this.post(`/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/control/command/${encodeURIComponent(args.commandId)}/cancel`, {
      ownerSessionId: args.ownerSessionId,
      actor: args.actor,
      controlEpoch: args.controlEpoch,
    }, controller.signal)
  }

  public async executeBrowserControl(args: {
    browserSessionId: string
    ownerSessionId: string
    actor: MaxunControlActor
    controlEpoch: number
    commandId: string
    kind: MaxunControlKind
    mode?: MaxunControlMode
    coordinates?: { x: number; y: number }
    key?: string
    text?: string
    url?: string
    selector?: string
  }, signal: AbortSignal) {
    const { browserSessionId, ...body } = args
    try {
      return await this.post(`/sdk/browser-sessions/${encodeURIComponent(browserSessionId)}/control/command`, body as unknown as JsonRecord, signal)
    } catch (error) {
      if (signal.aborted) {
        await this.cancelBrowserControl({
          browserSessionId,
          ownerSessionId: args.ownerSessionId,
          actor: args.actor,
          controlEpoch: args.controlEpoch,
          commandId: args.commandId,
        }).catch(() => undefined)
        throw new Error('Maxun request cancelled')
      }
      throw error
    }
  }

  public async getBrowserScreenshot(
    args: { browserSessionId: string; ownerSessionId: string; epoch: number; fullPage?: boolean },
    signal: AbortSignal,
  ): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
    const headers = new Headers({ 'content-type': 'application/json' })
    if (this.apiKey) headers.set('x-api-key', this.apiKey)
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const requestSignal = AbortSignal.any([signal, timeout])
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/sdk/browser-sessions/${encodeURIComponent(args.browserSessionId)}/screenshot`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ownerSessionId: args.ownerSessionId, epoch: args.epoch, fullPage: args.fullPage === true }),
        signal: requestSignal,
      })
    } catch (error) {
      if (signal.aborted) throw new Error('Maxun request cancelled')
      if (error instanceof Error && error.name === 'TimeoutError') throw new Error('Maxun request timed out')
      throw new Error('Maxun service is unavailable')
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`
      try {
        const body = await response.json() as JsonRecord
        if (typeof body.code === 'string') detail = body.code
      } catch {}
      if (response.status === 401 || response.status === 403) throw new Error('Maxun authentication failed')
      throw new Error(`Maxun request failed: ${detail}`)
    }
    return { bytes: await response.arrayBuffer(), mimeType: response.headers.get('content-type') ?? 'image/png' }
  }

  public createDraft(args: { url: string; name: string | undefined; description: string | undefined }, signal: AbortSignal) {
    const body: JsonRecord = { url: args.url }
    if (args.name) body.name = args.name
    if (args.description) body.description = args.description
    return this.post('/sdk/recorder/drafts', body, signal)
  }

  public getDraft(draftId: string, signal: AbortSignal) {
    return this.request(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}`, { method: 'GET' }, signal)
  }

  public selectList(draftId: string, listCandidateId: string, limit: number | undefined, signal: AbortSignal) {
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/select-list`, {
      listCandidateId,
      ...limit === undefined ? {} : { limit },
    }, signal)
  }

  public updateField(draftId: string, fieldId: string, action: 'include' | 'exclude' | 'rename', fieldName: string | undefined, signal: AbortSignal) {
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/fields`, {
      fieldId,
      action,
      ...fieldName ? { name: fieldName } : {},
    }, signal)
  }

  public updateOptions(draftId: string, limit: number | null | undefined, signal: AbortSignal) {
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/options`, { limit: limit ?? null }, signal)
  }

  public preview(draftId: string, followPagination: boolean, limit: number | undefined, signal: AbortSignal) {
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/preview`, {
      followPagination,
      ...limit === undefined ? {} : { limit },
    }, signal)
  }

  public validate(draftId: string, scope: 'current-page' | 'multi-page', signal: AbortSignal) {
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/validate`, { scope }, signal, [422])
  }

  public compile(draftId: string, robotName: string | undefined, signal: AbortSignal) {
    const body: JsonRecord = {}
    if (robotName) body.robotName = robotName
    return this.post(`/sdk/recorder/drafts/${encodeURIComponent(draftId)}/compile`, body, signal)
  }

  public runRobot(robotId: string, signal: AbortSignal) {
    return this.post(`/sdk/robots/${encodeURIComponent(robotId)}/execute`, {}, signal)
  }
}

function clientFromConfig(config: Config): MaxunClient {
  const baseUrl = (config.baseUrl ?? process.env.MAXUN_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '')
  const apiKeyEnv = config.apiKeyEnv ?? DEFAULT_API_KEY_ENV
  const serviceInstanceId = config.serviceInstanceId?.trim() || baseUrl
  return new MaxunClient(baseUrl, process.env[apiKeyEnv], config.timeoutMs ?? DEFAULT_TIMEOUT_MS, serviceInstanceId)
}

function bodyData(body: JsonRecord): JsonRecord {
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) throw new Error('Maxun returned no operation data')
  return body.data as JsonRecord
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function draftData(body: JsonRecord): DraftBody {
  const data = bodyData(body)
  const record = data
  return { draft_id: String(record.id ?? ''), data }
}

function previewData(body: JsonRecord, draftId: string): PreviewBody {
  const data = bodyData(body) as JsonRecord
  return {
    draft_id: draftId,
    rows: Array.isArray(data.rows) ? data.rows.filter(isJsonRecord) : [],
    diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics.filter(isJsonRecord) : [],
    pages_visited: Number(data.pagesVisited ?? 0),
    truncated: data.truncated === true,
  }
}

function validationData(body: JsonRecord, draftId: string): ValidationBody {
  const data = bodyData(body) as JsonRecord
  return {
    draft_id: draftId,
    valid: data.valid === true,
    scope: String(data.scope ?? ''),
    diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics.filter(isJsonRecord) : [],
    coverage: isJsonRecord(data.coverage) ? data.coverage : {},
    pages_visited: Number(data.pagesVisited ?? 0),
  }
}

function compileData(body: JsonRecord, draftId: string): CompileBody {
  const data = bodyData(body) as JsonRecord
  return {
    draft_id: draftId,
    robot_id: String(data.robotId ?? ''),
    name: String(data.name ?? ''),
    url: String(data.url ?? ''),
    fields: Array.isArray(data.fields) ? data.fields.filter((field): field is string => typeof field === 'string') : [],
    pagination: isJsonRecord(data.pagination) ? data.pagination : {},
    limit: typeof data.limit === 'number' ? data.limit : null,
    existing: body.existing === true,
  }
}

function runData(body: JsonRecord): RunResult {
  const outer = body.data
  if (!outer || typeof outer !== 'object') throw new Error('Maxun returned no run result')
  const data = outer as JsonRecord
  const nested = data.data
  const rows = nested && typeof nested === 'object' && Array.isArray((nested as JsonRecord).listData)
    ? (nested as JsonRecord).listData
    : []
  return { runId: String(data.runId ?? ''), status: String(data.status ?? ''), rows: rows as unknown as JsonRecord[] }
}

function claimData(body: JsonRecord): ResourceClaim {
  const data = bodyData(body)
  return {
    resourceType: data.resourceType === 'browser' ? 'browser' : 'draft',
    resourceId: String(data.resourceId ?? ''),
    ownerSessionId: String(data.ownerSessionId ?? ''),
    epoch: Number(data.epoch ?? 0),
    existing: body.existing === true || data.existing === true,
    ...(typeof data.serviceInstanceId === 'string' ? { serviceInstanceId: data.serviceInstanceId } : {}),
  }
}

function browserData(body: JsonRecord): BrowserSession {
  const data = bodyData(body)
  return {
    browserSessionId: String(data.browserSessionId ?? ''),
    serviceInstanceId: String(data.serviceInstanceId ?? ''),
    browserStatus: data.browserStatus === 'gone' ? 'gone' : 'active',
    status: data.status === 'initializing' || data.status === 'ready' || data.status === 'failed' ? data.status : 'reserved',
    currentUrl: typeof data.currentUrl === 'string' ? data.currentUrl : null,
    ...(typeof data.ownerSessionId === 'string' ? { ownerSessionId: data.ownerSessionId } : {}),
    ...(typeof data.epoch === 'number' ? { epoch: data.epoch } : {}),
  }
}

type MaxunToolExec = { signal: AbortSignal; agent?: { session?: Session } }
type CorrelationPatch = Partial<Pick<MaxunCorrelation,
  'browserSessionId' | 'browserStatus' | 'draftId' | 'robotId' | 'runId' | 'url' | 'status' | 'lastValidation' | 'ownerEpoch' | 'controlActor' | 'controlEpoch' | 'observationEpoch' | 'observationReady' | 'lastObservationAt' | 'serviceInstanceId'>>
  & { lastError?: MaxunErrorSummary | null }

function correlationError(error: unknown): MaxunErrorSummary {
  const message = error instanceof Error ? error.message : 'Maxun operation failed'
  const code = message.includes('authentication failed')
    ? 'authentication_failed'
    : message.match(/Maxun request failed: ([a-z0-9_]+)/i)?.[1]
      ?? message.match(/\(([a-z0-9_]+)\)/i)?.[1]
      ?? 'maxun_operation_failed'
  return { code, message: message.slice(0, 240) }
}

function appendCorrelation(exec: MaxunToolExec, client: MaxunClient, patch: CorrelationPatch): MaxunCorrelation | undefined {
  const session = exec.agent?.session
  if (session === undefined) return undefined
  const previous = foldMaxunCorrelation(session.events)
  const { lastError, url, ...patchWithoutError } = patch
  const previousWithoutError = previous === null
    ? {}
    : (({ lastError: _ignored, ...rest }) => rest)(previous)
  const sanitizedUrl = url === undefined ? undefined : sanitizeCorrelationUrl(url)
  const base: Partial<MaxunCorrelation> = {
    ...(lastError === null ? previousWithoutError : previous ?? {}),
    ...patchWithoutError,
    ...(sanitizedUrl === undefined ? {} : { url: sanitizedUrl }),
  }
  const next: MaxunCorrelation = {
    ...base,
    version: MAXUN_CORRELATION_VERSION,
    serviceInstanceId: patch.serviceInstanceId ?? client.serviceInstanceId,
    ownerSessionId: String(session.id),
    ownerEpoch: patch.ownerEpoch ?? (previous?.ownerSessionId === String(session.id) ? previous.ownerEpoch : 1),
    browserStatus: patch.browserStatus ?? previous?.browserStatus ?? 'not-attached',
    status: patch.status ?? previous?.status ?? 'draft-ready',
    updatedAt: Date.now(),
    ...(lastError === undefined || lastError === null ? {} : { lastError }),
  }
  session.append('maxun/correlation', { version: MAXUN_CORRELATION_VERSION, state: next })
  return next
}

async function tracked<T>(
  exec: MaxunToolExec,
  client: MaxunClient,
  before: CorrelationPatch | undefined,
  after: (value: T) => CorrelationPatch,
  operation: () => Promise<T>,
  failurePatch?: CorrelationPatch,
): Promise<T> {
  if (before) appendCorrelation(exec, client, { ...before, lastError: null })
  try {
    const value = await operation()
    appendCorrelation(exec, client, { ...after(value), lastError: null })
    return value
  } catch (error) {
    appendCorrelation(exec, client, {
      ...(failurePatch ?? before ?? {}),
      status: failurePatch?.status ?? 'failed',
      lastError: correlationError(error),
    })
    throw error
  }
}

function requiredSession(exec: MaxunToolExec): Session {
  const session = exec.agent?.session
  if (!session) throw new Error('This Maxun ownership operation requires a durable Harness session')
  return session
}

type ClaimOutput = {
  resource_type: 'draft' | 'browser'
  resource_id: string
  owner_session_id: string
  epoch: number
  existing: boolean
}

type BrowserOutput = {
  browser_session_id: string
  service_instance_id: string
  browser_status: 'active' | 'gone'
  status: 'reserved' | 'initializing' | 'ready' | 'failed'
  current_url: string | null
  owner_session_id?: string
  epoch?: number
}

type ControlLeaseOutput = {
  browser_session_id: string
  owner_session_id: string
  actor: 'agent' | 'human'
  control_epoch: number
  expires_at: string
  current_url: string | null
  browser_status: 'active' | 'gone'
  observation_epoch: number
  observation_ready: boolean
}

type ControlResultOutput = {
  command_id: string
  applied: boolean
  recorded: boolean
  browser_status: 'active' | 'gone'
  current_url: string | null
  control_epoch: number
  observation_epoch: number
  observed_at: number
}

function claimOutput(value: JsonRecord): ClaimOutput {
  const claim = claimData(value)
  return {
    resource_type: claim.resourceType,
    resource_id: claim.resourceId,
    owner_session_id: claim.ownerSessionId,
    epoch: claim.epoch,
    existing: claim.existing,
  }
}

function browserOutput(value: BrowserSession): BrowserOutput {
  return {
    browser_session_id: value.browserSessionId,
    service_instance_id: value.serviceInstanceId,
    browser_status: value.browserStatus,
    status: value.status,
    current_url: value.currentUrl ?? null,
    ...(value.ownerSessionId ? { owner_session_id: value.ownerSessionId } : {}),
    ...(value.epoch === undefined ? {} : { epoch: value.epoch }),
  }
}

function controlLeaseOutput(body: JsonRecord, browserSessionId: string, ownerSessionId: string, actor: 'agent' | 'human'): ControlLeaseOutput {
  const data = bodyData(body)
  return {
    browser_session_id: String(data.browserSessionId ?? browserSessionId),
    owner_session_id: String(data.ownerSessionId ?? ownerSessionId),
    actor: data.actor === 'human' ? 'human' : actor,
    control_epoch: Number(data.controlEpoch ?? 0),
    expires_at: String(data.expiresAt ?? ''),
    current_url: typeof data.currentUrl === 'string' ? data.currentUrl : null,
    browser_status: data.browserStatus === 'gone' ? 'gone' : 'active',
    observation_epoch: Number(data.observationEpoch ?? data.controlEpoch ?? 0),
    observation_ready: data.observationReady !== false,
  }
}

function controlResultOutput(body: JsonRecord): ControlResultOutput {
  const data = bodyData(body)
  return {
    command_id: String(data.commandId ?? ''),
    applied: data.applied === true,
    recorded: data.recorded === true,
    browser_status: data.browserStatus === 'gone' ? 'gone' : 'active',
    current_url: typeof data.currentUrl === 'string' ? data.currentUrl : null,
    control_epoch: Number(data.controlEpoch ?? 0),
    observation_epoch: Number(data.observationEpoch ?? 0),
    observed_at: Number(data.observedAt ?? Date.now()),
  }
}

export interface BrowserScreenshot {
  mimeType: 'image/png' | 'image/jpeg'
  dataUrl: string
}

export class MaxunBrowserService extends TypertRemoteService {
  static Config = Config

  private readonly client: MaxunClient

  public constructor(ctx: Context, config: Config) {
    super(ctx, 'maxunBrowser')
    this.client = clientFromConfig(config)
  }

  /** Issue a short-lived stream capability for the current session's owner claim. */
  @Remote('streamCapability')
  public async remoteStreamCapability(
    agent: Agent,
    request: { browserSessionId: string; epoch: number },
  ): Promise<MaxunBrowserStreamCapability> {
    const body = await this.client.getBrowserStreamCapability({
      browserSessionId: request.browserSessionId,
      ownerSessionId: String(agent.session.id),
      epoch: request.epoch,
    }, new AbortController().signal)
    const data = bodyData(body)
    return {
      capability: String(data.capability ?? ''),
      expiresAt: String(data.expiresAt ?? ''),
      streamUrl: String(data.streamUrl ?? ''),
      serviceInstanceId: String(data.serviceInstanceId ?? this.client.serviceInstanceId),
      browserSessionId: String(data.browserSessionId ?? request.browserSessionId),
      ownerSessionId: String(data.ownerSessionId ?? agent.session.id),
      epoch: Number(data.epoch ?? request.epoch),
    }
  }

  /** Acquire a separate human or agent control capability; never the API key. */
  @Remote('controlCapability')
  public async remoteControlCapability(
    agent: Agent,
    request: { browserSessionId: string; actor: MaxunControlActor },
  ): Promise<MaxunBrowserControlCapability> {
    const body = await this.client.getBrowserControlCapability({
      browserSessionId: request.browserSessionId,
      ownerSessionId: String(agent.session.id),
      actor: request.actor,
    }, new AbortController().signal)
    const data = bodyData(body)
    const controlEpoch = Number(data.controlEpoch ?? 0)
    const observationEpoch = Number(data.observationEpoch ?? controlEpoch)
    const observationReady = data.observationReady !== false
    const currentUrl = typeof data.currentUrl === 'string' ? data.currentUrl : undefined
    appendCorrelation({ agent, signal: new AbortController().signal }, this.client, {
      browserSessionId: request.browserSessionId,
      browserStatus: data.browserStatus === 'gone' ? 'gone' : 'active',
      controlActor: request.actor,
      controlEpoch,
      observationEpoch,
      observationReady,
      ...(observationReady ? { lastObservationAt: Date.now() } : {}),
      lastValidation: null,
      ...(currentUrl === undefined ? {} : { url: currentUrl }),
    })
    return {
      capability: String(data.capability ?? ''),
      expiresAt: String(data.expiresAt ?? ''),
      streamUrl: String(data.streamUrl ?? ''),
      serviceInstanceId: String(data.serviceInstanceId ?? this.client.serviceInstanceId),
      browserSessionId: String(data.browserSessionId ?? request.browserSessionId),
      ownerSessionId: String(data.ownerSessionId ?? agent.session.id),
      actor: data.actor === 'human' ? 'human' : 'agent',
      controlEpoch,
      observationEpoch,
      observationReady,
    }
  }

  /** Return control to the agent and expose a pending observation barrier. */
  @Remote('returnControl')
  public async remoteReturnControl(
    agent: Agent,
    request: { browserSessionId: string },
  ): Promise<{
    controlEpoch: number
    actor: 'agent'
    currentUrl: string | null
    browserStatus: 'active' | 'gone'
    observationReady: boolean
    observedAt: number
  }> {
    const body = await this.client.getBrowserControlCapability({
      browserSessionId: request.browserSessionId,
      ownerSessionId: String(agent.session.id),
      actor: 'agent',
    }, new AbortController().signal)
    const data = bodyData(body)
    const controlEpoch = Number(data.controlEpoch ?? 0)
    const observationEpoch = Number(data.observationEpoch ?? controlEpoch)
    const observationReady = data.observationReady === true
    const currentUrl = typeof data.currentUrl === 'string' ? data.currentUrl : null
    appendCorrelation({ agent, signal: new AbortController().signal }, this.client, {
      browserSessionId: request.browserSessionId,
      browserStatus: data.browserStatus === 'gone' ? 'gone' : 'active',
      controlActor: 'agent',
      controlEpoch,
      observationEpoch,
      observationReady,
      ...(observationReady ? { lastObservationAt: Date.now() } : {}),
      lastValidation: null,
      ...(currentUrl === null ? {} : { url: currentUrl }),
      status: 'draft-ready',
    })
    return {
      controlEpoch,
      actor: 'agent',
      currentUrl,
      browserStatus: data.browserStatus === 'gone' ? 'gone' : 'active',
      observationReady,
      observedAt: Date.now(),
    }
  }

  /** Acknowledge the post-handoff full rrweb snapshot before agent commands. */
  @Remote('ackObservation')
  public async remoteAcknowledgeObservation(
    agent: Agent,
    request: { browserSessionId: string; controlEpoch: number },
  ): Promise<{ controlEpoch: number; observationReady: boolean; observedAt: number }> {
    const body = await this.client.acknowledgeBrowserObservation({
      browserSessionId: request.browserSessionId,
      ownerSessionId: String(agent.session.id),
      controlEpoch: request.controlEpoch,
    }, new AbortController().signal)
    const data = bodyData(body)
    const nextControlEpoch = Number(data.controlEpoch ?? request.controlEpoch)
    appendCorrelation({ agent, signal: new AbortController().signal }, this.client, {
      browserSessionId: request.browserSessionId,
      browserStatus: data.browserStatus === 'gone' ? 'gone' : 'active',
      controlActor: 'agent',
      controlEpoch: nextControlEpoch,
      observationEpoch: Number(data.observationEpoch ?? nextControlEpoch),
      observationReady: true,
      lastObservationAt: Date.now(),
      lastValidation: null,
    })
    return { controlEpoch: nextControlEpoch, observationReady: true, observedAt: Date.now() }
  }

  /** Capture one ephemeral current-browser fallback screenshot for the UI. */
  @Remote('screenshot')
  public async remoteScreenshot(
    agent: Agent,
    request: { browserSessionId: string; epoch: number; fullPage?: boolean },
  ): Promise<BrowserScreenshot> {
    const result = await this.client.getBrowserScreenshot({
      browserSessionId: request.browserSessionId,
      ownerSessionId: String(agent.session.id),
      epoch: request.epoch,
      ...(request.fullPage === undefined ? {} : { fullPage: request.fullPage }),
    }, new AbortController().signal)
    if (result.bytes.byteLength > 4 * 1024 * 1024) throw new Error('Maxun screenshot exceeds the 4 MiB UI limit')
    const mimeType: BrowserScreenshot['mimeType'] = result.mimeType.startsWith('image/jpeg') ? 'image/jpeg' : 'image/png'
    return { mimeType, dataUrl: `data:${mimeType};base64,${Buffer.from(result.bytes).toString('base64')}` }
  }
}

export function apply(ctx: Context, config: Config): void {
  new MaxunBrowserService(ctx, config)
  const client = clientFromConfig(config)
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('tool-maxun: timeoutMs must be a positive integer')

  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register(maxunCorrelationProjection)
  })

  ctx.systemPrompt.section({
    name: 'tool:maxun',
    order: 107,
    text: 'Use the semantic Maxun Recorder Draft sequence for list extraction: create a draft, inspect opaque list and field candidates, select a list, include/exclude/rename fields by opaque IDs, preview and validate, compile to a native robot, then run it. Never author CSS/XPath selectors or use browser scripting. Maxun owns selector discovery and persistence. Resource claims, browser control leases, and browser sessions require explicit ownership operations in a durable Harness session. Agent browser control is epoch-bound and cannot submit free-form human credentials; use the human handoff for login, MFA, or CAPTCHA.',
  })

  ctx.tools.register(defineTool({
    name: 'maxun_claim_resource',
    description: 'Explicitly claim one opaque Maxun draft or browser session for the current durable Harness session. A conflicting session receives a structured error; claims are never implicit.',
    parameters: {
      resource_type: { type: 'string', required: true, enum: ['draft', 'browser'] },
      resource_id: { type: 'string', required: true },
    },
    timeoutMs,
    output: { schema: CLAIM_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { resource_type: 'draft' | 'browser'; resource_id: string }, exec) {
      const session = requiredSession(exec)
      const resourceId = assertNonEmpty(args.resource_id, 'resource_id')
      const claim = await tracked(
        exec,
        client,
        args.resource_type === 'draft'
          ? { draftId: resourceId }
          : { browserSessionId: resourceId, browserStatus: 'unknown' },
        (value) => {
          const data = claimData(value)
          return {
            ...(args.resource_type === 'draft' ? { draftId: resourceId } : { browserSessionId: resourceId, browserStatus: 'active' as const }),
            ownerEpoch: data.epoch,
            status: 'draft-ready' as const,
            ...(data.serviceInstanceId ? { serviceInstanceId: data.serviceInstanceId } : {}),
          }
        },
        () => client.claimResource({ resourceType: args.resource_type, resourceId, ownerSessionId: String(session.id) }, exec.signal),
      )
      return claimOutput(claim)
    },
    presentCall: args => ({ card: 'generic', title: `Claim Maxun ${(args as { resource_type?: string }).resource_type ?? 'resource'}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_release_resource',
    description: 'Explicitly release a Maxun draft or browser claim owned by the current durable Harness session and epoch.',
    parameters: {
      resource_type: { type: 'string', required: true, enum: ['draft', 'browser'] },
      resource_id: { type: 'string', required: true },
      epoch: { type: 'integer', required: true },
    },
    timeoutMs,
    output: { schema: { type: 'object', additionalProperties: false, properties: { released: { type: 'boolean', required: true } } }, render: renderJson },
    async execute(args: { resource_type: 'draft' | 'browser'; resource_id: string; epoch: number }, exec) {
      const session = requiredSession(exec)
      const resourceId = assertNonEmpty(args.resource_id, 'resource_id')
      await tracked(
        exec,
        client,
        args.resource_type === 'draft'
          ? { draftId: resourceId, ownerEpoch: args.epoch }
          : { browserSessionId: resourceId, browserStatus: 'active', ownerEpoch: args.epoch },
        () => args.resource_type === 'browser'
          ? {
            browserSessionId: resourceId,
            browserStatus: 'gone' as const,
            status: 'degraded' as const,
            ownerEpoch: args.epoch,
          }
          : { draftId: resourceId, status: 'degraded' as const, ownerEpoch: args.epoch },
        () => client.releaseResource({
          resourceType: args.resource_type,
          resourceId,
          ownerSessionId: String(session.id),
          epoch: args.epoch,
        }, exec.signal),
      )
      return { released: true }
    },
    presentCall: args => ({ card: 'generic', title: `Release Maxun ${(args as { resource_type?: string }).resource_type ?? 'resource'}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_create_browser_session',
    description: 'Reserve a reconnectable Maxun browser session for the current durable Harness session. Browser/page telemetry is never returned or persisted in the Harness session.',
    parameters: {},
    timeoutMs,
    output: { schema: BROWSER_OUTPUT_SCHEMA, render: renderJson },
    async execute(_args: Record<string, never>, exec) {
      const session = requiredSession(exec)
      const browser = browserData(await tracked(
        exec,
        client,
        undefined,
        (value) => {
          const data = browserData(value)
          return {
            browserSessionId: data.browserSessionId,
            browserStatus: data.browserStatus,
            ownerEpoch: data.epoch ?? 1,
            status: 'draft-ready' as const,
            serviceInstanceId: data.serviceInstanceId,
          }
        },
        () => client.createBrowserSession(String(session.id), exec.signal),
        { status: 'degraded', browserStatus: 'unknown' },
      ))
      return browserOutput(browser)
    },
    presentCall: () => ({ card: 'generic', title: 'Reserve Maxun browser session', kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_get_browser_session',
    description: 'Check whether an owned Maxun browser session survived a Harness refresh. A missing session is reported as gone while durable draft/robot IDs remain correlated.',
    parameters: { browser_session_id: { type: 'string', required: true } },
    timeoutMs,
    output: { schema: BROWSER_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { browser_session_id: string }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      const browser = browserData(await tracked(
        exec,
        client,
        { browserSessionId, browserStatus: 'unknown' },
        (value) => {
          const data = browserData(value)
          return { browserSessionId, browserStatus: data.browserStatus, status: data.browserStatus === 'gone' ? 'degraded' as const : 'draft-ready' as const, serviceInstanceId: data.serviceInstanceId }
        },
        async () => {
          const response = await client.getBrowserSession(browserSessionId, String(session.id), exec.signal)
          if (response.code === 'resource_not_found') throw new Error('Maxun browser session is gone (resource_not_found)')
          return response
        },
        { browserSessionId, browserStatus: 'gone', status: 'degraded' },
      ))
      return browserOutput(browser)
    },
    presentCall: args => ({ card: 'generic', title: `Check Maxun browser ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_release_browser_session',
    description: 'Explicitly release an owned Maxun browser session using its claim epoch.',
    parameters: {
      browser_session_id: { type: 'string', required: true },
      epoch: { type: 'integer', required: true },
    },
    timeoutMs,
    output: { schema: { type: 'object', additionalProperties: false, properties: { released: { type: 'boolean', required: true } } }, render: renderJson },
    async execute(args: { browser_session_id: string; epoch: number }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      await tracked(
        exec,
        client,
        { browserSessionId, browserStatus: 'active', ownerEpoch: args.epoch },
        () => ({ browserSessionId, browserStatus: 'gone' as const, status: 'degraded' as const, ownerEpoch: args.epoch }),
        () => client.deleteBrowserSession({ browserSessionId, ownerSessionId: String(session.id), epoch: args.epoch }, exec.signal),
      )
      return { released: true }
    },
    presentCall: args => ({ card: 'generic', title: `Release Maxun browser ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_acquire_browser_control',
    description: 'Acquire the server-side agent control lease for an owned Maxun browser. Control is epoch-bound; human takeover invalidates the old epoch. Returns only compact lease and observation metadata.',
    parameters: { browser_session_id: { type: 'string', required: true } },
    timeoutMs,
    output: { schema: CONTROL_LEASE_SCHEMA, render: renderJson },
    async execute(args: { browser_session_id: string }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      const output = await tracked(
        exec,
        client,
        { browserSessionId, browserStatus: 'active' },
        (value) => {
          const lease = controlLeaseOutput(value, browserSessionId, String(session.id), 'agent')
          return {
            browserSessionId,
            browserStatus: lease.browser_status,
            controlActor: lease.actor,
            controlEpoch: lease.control_epoch,
            observationEpoch: lease.observation_epoch,
            observationReady: lease.observation_ready,
            ...(lease.observation_ready ? { lastObservationAt: Date.now() } : {}),
            lastValidation: null,
            status: 'draft-ready' as const,
          }
        },
        () => client.getBrowserControlCapability({ browserSessionId, ownerSessionId: String(session.id), actor: 'agent' }, exec.signal),
      )
      return controlLeaseOutput(output, browserSessionId, String(session.id), 'agent')
    },
    presentCall: args => ({ card: 'generic', title: `Acquire Maxun agent control ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_return_browser_control',
    description: 'Return control to the agent after human assistance. Advances the control epoch and starts a server-enforced fresh-observation barrier; agent commands remain blocked until the read-only stream acknowledges a new full snapshot.',
    parameters: { browser_session_id: { type: 'string', required: true } },
    timeoutMs,
    output: { schema: CONTROL_LEASE_SCHEMA, render: renderJson },
    async execute(args: { browser_session_id: string }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      const output = await tracked(
        exec,
        client,
        { browserSessionId, browserStatus: 'active' },
        (value) => {
          const lease = controlLeaseOutput(value, browserSessionId, String(session.id), 'agent')
          return {
            browserSessionId,
            browserStatus: lease.browser_status,
            controlActor: lease.actor,
            controlEpoch: lease.control_epoch,
            observationEpoch: lease.observation_epoch,
            observationReady: lease.observation_ready,
            ...(lease.observation_ready ? { lastObservationAt: Date.now() } : {}),
            lastValidation: null,
            status: 'draft-ready' as const,
          }
        },
        () => client.getBrowserControlCapability({ browserSessionId, ownerSessionId: String(session.id), actor: 'agent' }, exec.signal),
      )
      return controlLeaseOutput(output, browserSessionId, String(session.id), 'agent')
    },
    presentCall: args => ({ card: 'generic', title: `Return Maxun control ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_browser_control',
    description: 'Run one epoch-bound, server-authorized agent browser command. Agent tools cannot submit free-form text; use human handoff for login, MFA, CAPTCHA, or sensitive input. Record mode is explicit and only records supported workflow edits.',
    parameters: {
      browser_session_id: { type: 'string', required: true },
      control_epoch: { type: 'integer', required: true },
      command_id: { type: 'string', required: true },
      kind: { type: 'string', required: true, enum: ['click', 'key', 'navigate', 'scroll', 'refresh', 'pause', 'resume', 'step', 'abort'] },
      mode: { type: 'string', enum: ['assist', 'record'] },
      x: { type: 'number' },
      y: { type: 'number' },
      key: { type: 'string' },
      url: { type: 'string' },
    },
    timeoutMs,
    output: { schema: CONTROL_RESULT_SCHEMA, render: renderJson },
    async execute(args: {
      browser_session_id: string
      control_epoch: number
      command_id: string
      kind: Exclude<MaxunControlKind, 'type'>
      mode?: MaxunControlMode
      x?: number
      y?: number
      key?: string
      url?: string
    }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      const commandId = assertNonEmpty(args.command_id, 'command_id')
      if (args.kind === 'key' && args.key !== undefined && !SAFE_AGENT_KEYS.has(args.key)) {
        throw new Error('Agent browser control accepts navigation keys only; use human handoff for text entry')
      }
      const output = await tracked(
        exec,
        client,
        { browserSessionId, browserStatus: 'active', controlEpoch: args.control_epoch },
        (value) => {
          const result = controlResultOutput(value)
          return {
            browserSessionId,
            browserStatus: result.browser_status,
            controlEpoch: result.control_epoch,
            observationEpoch: result.observation_epoch,
            lastObservationAt: result.observed_at,
            ...(result.current_url === null ? {} : { url: result.current_url }),
            status: 'draft-ready' as const,
          }
        },
        () => client.executeBrowserControl({
          browserSessionId,
          ownerSessionId: String(session.id),
          actor: 'agent',
          controlEpoch: args.control_epoch,
          commandId,
          kind: args.kind,
          ...(args.mode === undefined ? {} : { mode: args.mode }),
          ...(args.x === undefined || args.y === undefined ? {} : { coordinates: { x: args.x, y: args.y } }),
          ...(args.key === undefined ? {} : { key: args.key }),
          ...(args.url === undefined ? {} : { url: args.url }),
        }, exec.signal),
      )
      return controlResultOutput(output)
    },
    presentCall: args => ({ card: 'generic', title: `Control Maxun browser ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_release_browser_control',
    description: 'Release the current agent or human control lease. Releasing advances the control epoch and cancels in-flight commands.',
    parameters: { browser_session_id: { type: 'string', required: true }, control_epoch: { type: 'integer', required: true }, actor: { type: 'string', required: true, enum: ['agent', 'human'] } },
    timeoutMs,
    output: { schema: { type: 'object', additionalProperties: false, properties: { control_epoch: { type: 'integer', required: true }, released: { type: 'boolean', required: true } } }, render: renderJson },
    async execute(args: { browser_session_id: string; control_epoch: number; actor: MaxunControlActor }, exec) {
      const session = requiredSession(exec)
      const browserSessionId = assertNonEmpty(args.browser_session_id, 'browser_session_id')
      const body = await client.releaseBrowserControl({
        browserSessionId,
        ownerSessionId: String(session.id),
        actor: args.actor,
        controlEpoch: args.control_epoch,
      }, exec.signal)
      const data = bodyData(body)
      appendCorrelation(exec, client, { browserSessionId, browserStatus: 'active', controlActor: args.actor, controlEpoch: Number(data.controlEpoch ?? args.control_epoch + 1), observationEpoch: Number(data.controlEpoch ?? args.control_epoch + 1), lastObservationAt: Date.now(), status: 'degraded' })
      return { released: true, control_epoch: Number(data.controlEpoch ?? args.control_epoch + 1) }
    },
    presentCall: args => ({ card: 'generic', title: `Release Maxun control ${(args as { browser_session_id?: string }).browser_session_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_create_recorder_draft',
    description: 'Discover semantic repeated-list and field candidates for a URL in a server-side Maxun Recorder Draft. Returns opaque IDs, samples, tags, attributes, and pagination metadata; never returns selectors.',
    parameters: {
      url: { type: 'string', required: true, description: 'Full URL of the list page.' },
      name: { type: 'string', description: 'Optional draft name.' },
      description: { type: 'string', description: 'Optional extraction intent used as draft context, not as a selector instruction.' },
    },
    timeoutMs,
    output: { schema: DRAFT_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { url: string; name?: string; description?: string }, exec) {
      const url = assertNonEmpty(args.url, 'url')
      const data = draftData(await tracked(
        exec,
        client,
        undefined,
        value => ({ draftId: draftData(value).draft_id, url, status: 'draft-ready' }),
        () => client.createDraft({ url, name: args.name?.trim(), description: args.description?.trim() }, exec.signal),
        { url },
      ))
      return data
    },
    presentCall: args => ({ card: 'generic', title: `Discover Maxun Recorder Draft for ${(args as { url?: string }).url ?? 'URL'}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_select_list_candidate',
    description: 'Select one opaque repeated-list candidate for a Maxun Recorder Draft and optionally set the requested row limit.',
    parameters: {
      draft_id: { type: 'string', required: true },
      list_candidate_id: { type: 'string', required: true },
      limit: { type: 'integer', description: 'Optional positive row limit.' },
    },
    timeoutMs,
    output: { schema: DRAFT_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { draft_id: string; list_candidate_id: string; limit?: number }, exec) {
      const draftId = assertNonEmpty(args.draft_id, 'draft_id')
      const data = draftData(await tracked(
        exec,
        client,
        { draftId, status: 'draft-ready' },
        () => ({ draftId, status: 'draft-ready' }),
        () => client.selectList(draftId, assertNonEmpty(args.list_candidate_id, 'list_candidate_id'), args.limit, exec.signal),
      ))
      return { ...data, draft_id: draftId }
    },
    presentCall: args => ({ card: 'generic', title: `Select Maxun list ${(args as { list_candidate_id?: string }).list_candidate_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_update_draft_field',
    description: 'Semantically include, exclude, or rename a field candidate by opaque field ID. The model never supplies a selector.',
    parameters: {
      draft_id: { type: 'string', required: true },
      field_id: { type: 'string', required: true },
      action: { type: 'string', required: true, enum: ['include', 'exclude', 'rename'] },
      name: { type: 'string', description: 'Required only for rename.' },
    },
    timeoutMs,
    output: { schema: DRAFT_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { draft_id: string; field_id: string; action: 'include' | 'exclude' | 'rename'; name?: string }, exec) {
      const draftId = assertNonEmpty(args.draft_id, 'draft_id')
      const data = draftData(await tracked(
        exec,
        client,
        { draftId, status: 'draft-ready' },
        () => ({ draftId, status: 'draft-ready' }),
        () => client.updateField(draftId, assertNonEmpty(args.field_id, 'field_id'), args.action, args.name?.trim(), exec.signal),
      ))
      return { ...data, draft_id: draftId }
    },
    presentCall: args => ({ card: 'generic', title: `Update Maxun field ${(args as { field_id?: string }).field_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_preview_recorder_draft',
    description: 'Preview rows from the selected semantic draft, optionally following Maxun-detected pagination, with structured diagnostics.',
    parameters: {
      draft_id: { type: 'string', required: true },
      follow_pagination: { type: 'boolean', description: 'Follow tested pagination; defaults to true.' },
      limit: { type: 'integer', description: 'Optional preview row limit.' },
    },
    timeoutMs,
    output: { schema: PREVIEW_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { draft_id: string; follow_pagination?: boolean; limit?: number }, exec) {
      const draftId = assertNonEmpty(args.draft_id, 'draft_id')
      return previewData(await tracked(
        exec,
        client,
        { draftId, status: 'previewing' },
        () => ({ draftId, status: 'draft-ready' }),
        () => client.preview(draftId, args.follow_pagination !== false, args.limit, exec.signal),
      ), draftId)
    },
    presentCall: args => ({ card: 'generic', title: `Preview Maxun draft ${(args as { draft_id?: string }).draft_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_validate_recorder_draft',
    description: 'Validate selected semantic fields and pagination on the current page or across multiple pages. Returns coverage and diagnostics.',
    parameters: {
      draft_id: { type: 'string', required: true },
      scope: { type: 'string', enum: ['current-page', 'multi-page'], description: 'Validation scope; defaults to current-page.' },
    },
    timeoutMs,
    output: { schema: VALIDATION_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { draft_id: string; scope?: 'current-page' | 'multi-page' }, exec) {
      const draftId = assertNonEmpty(args.draft_id, 'draft_id')
      const scope = args.scope === 'multi-page' ? 'multi-page' : 'current-page'
      const result = await tracked(
        exec,
        client,
        { draftId, status: 'validating' },
        (value) => {
          const validation = validationData(value, draftId)
          const lastValidation: MaxunValidationSummary = {
            valid: validation.valid,
            scope: validation.scope === 'multi-page' ? 'multi-page' : 'current-page',
            pagesVisited: validation.pages_visited,
            diagnostics: validation.diagnostics.length,
          }
          return { draftId, status: 'draft-ready', lastValidation }
        },
        () => client.validate(draftId, scope, exec.signal),
      )
      return validationData(result, draftId)
    },
    presentCall: args => ({ card: 'generic', title: `Validate Maxun draft ${(args as { draft_id?: string }).draft_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_compile_recorder_draft',
    description: 'Compile a validated semantic Recorder Draft deterministically into a persisted native Maxun scrapeList robot. Returns the opaque robot ID for maxun_run_robot.',
    parameters: {
      draft_id: { type: 'string', required: true },
      robot_name: { type: 'string', description: 'Optional persisted robot name.' },
    },
    timeoutMs,
    output: { schema: COMPILE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { draft_id: string; robot_name?: string }, exec) {
      const draftId = assertNonEmpty(args.draft_id, 'draft_id')
      return compileData(await tracked(
        exec,
        client,
        { draftId, status: 'draft-ready' },
        (value) => {
          const compiled = compileData(value, draftId)
          return { draftId, robotId: compiled.robot_id, url: compiled.url, status: 'compiled' }
        },
        () => client.compile(draftId, args.robot_name?.trim(), exec.signal),
      ), draftId)
    },
    presentCall: args => ({ card: 'generic', title: `Compile Maxun draft ${(args as { draft_id?: string }).draft_id ?? ''}`, kind: 'execute' }),
  }))

  ctx.tools.register(defineTool({
    name: 'maxun_run_robot',
    description: 'Run a persisted Maxun robot through Maxun normal runtime and return compact extracted list rows.',
    parameters: {
      robot_id: { type: 'string', required: true, description: 'Opaque robot_id returned by maxun_compile_recorder_draft.' },
    },
    timeoutMs,
    output: { schema: RUN_OUTPUT_SCHEMA, render: renderJson },
    async execute(args: { robot_id: string }, exec) {
      const robotId = assertNonEmpty(args.robot_id, 'robot_id')
      return runData(await tracked(
        exec,
        client,
        { robotId, status: 'running' },
        (value) => {
          const run = runData(value)
          return { robotId, runId: run.runId, status: run.status === 'success' ? 'completed' : 'failed' }
        },
        () => client.runRobot(robotId, exec.signal),
      ))
    },
    presentCall: args => ({ card: 'generic', title: `Run Maxun robot ${(args as { robot_id?: string }).robot_id ?? ''}`, kind: 'execute' }),
  }))
}
