/**
 * Durable Maxun lifecycle correlation for one Harness session.
 *
 * The event is a whole-state snapshot. It carries identifiers and compact
 * lifecycle facts only; browser frames and page data remain outside the
 * session log.
 * @module @deepseek-ai/dsh-tool-maxun/correlation
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'

export const MAXUN_CORRELATION_VERSION = 1

export type MaxunBrowserStatus = 'not-attached' | 'active' | 'gone' | 'unknown'
export type MaxunLifecycleStatus =
  | 'draft-ready'
  | 'previewing'
  | 'validating'
  | 'compiled'
  | 'running'
  | 'completed'
  | 'degraded'
  | 'failed'

export interface MaxunValidationSummary {
  readonly valid: boolean
  readonly scope: 'current-page' | 'multi-page'
  readonly pagesVisited: number
  readonly diagnostics: number
}

export interface MaxunErrorSummary {
  readonly code: string
  readonly message: string
}

/** Compact, durable state for the current Maxun resources in one session. */
export interface MaxunCorrelation {
  readonly version: typeof MAXUN_CORRELATION_VERSION
  readonly serviceInstanceId: string
  readonly ownerSessionId: string
  readonly ownerEpoch: number
  readonly controlActor?: 'agent' | 'human'
  readonly controlEpoch?: number
  readonly observationEpoch?: number
  readonly observationReady?: boolean
  readonly lastObservationAt?: number
  readonly browserSessionId?: string
  readonly browserStatus: MaxunBrowserStatus
  readonly draftId?: string
  readonly robotId?: string
  readonly runId?: string
  readonly url?: string
  readonly status: MaxunLifecycleStatus
  readonly lastValidation?: MaxunValidationSummary | null
  readonly lastError?: MaxunErrorSummary
  readonly updatedAt: number
}

/** Whole-state durable event data for `maxun/correlation`. */
export interface MaxunCorrelationEvent {
  readonly version: typeof MAXUN_CORRELATION_VERSION
  readonly state: MaxunCorrelation
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Complete compact Maxun correlation state; never browser/page telemetry. */
    'maxun/correlation': MaxunCorrelationEvent
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Current compact Maxun correlation, or null before the first draft event. */
    maxun: MaxunCorrelation | null
  }
}

const validationSchema = zod.object({
  valid: zod.boolean(),
  scope: zod.union([zod.literal('current-page'), zod.literal('multi-page')]),
  pagesVisited: zod.number().int().nonnegative(),
  diagnostics: zod.number().int().nonnegative(),
})

const errorSchema = zod.object({
  code: zod.string().min(1),
  message: zod.string().min(1),
})

export const maxunCorrelationSchema: ZodType<MaxunCorrelation> = zod.object({
  version: zod.literal(MAXUN_CORRELATION_VERSION),
  serviceInstanceId: zod.string().min(1),
  ownerSessionId: zod.string().min(1),
  ownerEpoch: zod.number().int().positive(),
  controlActor: zod.union([zod.literal('agent'), zod.literal('human')]).optional(),
  controlEpoch: zod.number().int().positive().optional(),
  observationEpoch: zod.number().int().positive().optional(),
  observationReady: zod.boolean().optional(),
  lastObservationAt: zod.number().int().nonnegative().optional(),
  browserSessionId: zod.string().min(1).optional(),
  browserStatus: zod.union([
    zod.literal('not-attached'),
    zod.literal('active'),
    zod.literal('gone'),
    zod.literal('unknown'),
  ]),
  draftId: zod.string().min(1).optional(),
  robotId: zod.string().min(1).optional(),
  runId: zod.string().min(1).optional(),
  url: zod.string().url().optional(),
  status: zod.union([
    zod.literal('draft-ready'),
    zod.literal('previewing'),
    zod.literal('validating'),
    zod.literal('compiled'),
    zod.literal('running'),
    zod.literal('completed'),
    zod.literal('degraded'),
    zod.literal('failed'),
  ]),
  lastValidation: validationSchema.nullable().optional(),
  lastError: errorSchema.optional(),
  updatedAt: zod.number().int().nonnegative(),
}) as ZodType<MaxunCorrelation>

const correlationEventSchema: ZodType<MaxunCorrelationEvent> = zod.object({
  version: zod.literal(MAXUN_CORRELATION_VERSION),
  state: maxunCorrelationSchema,
}) as ZodType<MaxunCorrelationEvent>

/** Pure projection fold for the last valid Maxun correlation snapshot. */
export function applyMaxunCorrelationProjection(
  state: MaxunCorrelation | null,
  event: SessionEvent,
): MaxunCorrelation | null {
  if (event.type !== 'maxun/correlation') return state
  const parsed = correlationEventSchema.safeParse(event.data)
  return parsed.success ? parsed.data.state : state
}

/** Projection unit consumed by the shared Harness session projection registry. */
export const maxunCorrelationProjection: ProjectionDefinition<'maxun', MaxunCorrelation | null> = {
  key: 'maxun',
  schema: zod.nullable(maxunCorrelationSchema),
  init: () => null,
  apply: applyMaxunCorrelationProjection,
  view: state => state,
  stateVersion: MAXUN_CORRELATION_VERSION,
}

/** Fold a detached session event list without requiring a live Harness session. */
export function sanitizeCorrelationUrl(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

export function foldMaxunCorrelation(events: readonly SessionEvent[]): MaxunCorrelation | null {
  let state: MaxunCorrelation | null = null
  for (const event of events) state = applyMaxunCorrelationProjection(state, event)
  return state
}
