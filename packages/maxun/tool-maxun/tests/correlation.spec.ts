import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  applyMaxunCorrelationProjection,
  foldMaxunCorrelation,
  MAXUN_CORRELATION_VERSION,
  sanitizeCorrelationUrl,
} from '@deepseek-ai/dsh-tool-maxun'
import type { MaxunCorrelation } from '@deepseek-ai/dsh-tool-maxun'

const state: MaxunCorrelation = {
  version: MAXUN_CORRELATION_VERSION,
  serviceInstanceId: 'http://maxun.test/api',
  ownerSessionId: 'session-1',
  ownerEpoch: 1,
  browserStatus: 'not-attached' as const,
  draftId: 'draft-1',
  url: 'https://fixture.test/page1.html',
  status: 'draft-ready' as const,
  updatedAt: 10,
}

describe('Maxun durable correlation', () => {
  it('strips URL credentials, queries, and fragments before durable correlation', () => {
    expect(sanitizeCorrelationUrl('https://user:pass@fixture.test/callback?code=secret#token')).toBe('https://fixture.test/callback')
  })

  it('stores a compact log-only snapshot and folds it after cold reconstruction', () => {
    const session = Session.create(SessionId('session-1'))
    session.append('maxun/correlation', { version: MAXUN_CORRELATION_VERSION, state })

    expect(foldMaxunCorrelation(session.events)).toEqual(state)
    expect(session.deriveMessages()).toEqual([])
    expect(applyMaxunCorrelationProjection(null, session.events[0]!)).toEqual(state)

    const restored = Session.fromRestore(session.id, structuredClone(session.events), structuredClone(session.header))
    expect(foldMaxunCorrelation(restored.events)).toEqual(state)
    expect(restored.deriveMessages()).toEqual([])
  })

  it('leaves the projection unchanged for unrelated or malformed events', () => {
    expect(applyMaxunCorrelationProjection(state, {
      type: 'turn/start', seq: 0, time: 1, data: { turn: 1 },
    })).toBe(state)
    expect(applyMaxunCorrelationProjection(state, {
      type: 'maxun/correlation', seq: 1, time: 2,
      data: { version: 999, state },
    } as never)).toBe(state)
  })
})
