import { useEffect, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { Replayer, type eventWithTime } from 'rrweb'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  BrowserScreenshot,
  MaxunBrowserControlCapability,
  MaxunBrowserStreamCapability,
  MaxunCorrelation,
} from '@deepseek-ai/dsh-tool-maxun/client'
import type { MaxunKey } from './locales.ts'
import css from './BrowserDetails.module.css'

export type BrowserDetailsActions = {
  issueStreamCapability: (browserSessionId: string, epoch: number) => Promise<MaxunBrowserStreamCapability>
  issueControlCapability: (browserSessionId: string) => Promise<MaxunBrowserControlCapability>
  returnControl: (browserSessionId: string) => Promise<{
    controlEpoch: number
    actor: 'agent'
    currentUrl: string | null
    browserStatus: 'active' | 'gone'
    observationReady: boolean
    observedAt: number
  }>
  acknowledgeObservation: (
    browserSessionId: string,
    controlEpoch: number,
  ) => Promise<{ controlEpoch: number; observationReady: boolean; observedAt: number }>
  captureScreenshot: (browserSessionId: string, epoch: number) => Promise<BrowserScreenshot>
  closeDetails: () => void
}

type BrowserDetailsProps = PropsRuntime<'conversation.details.browser'> & BrowserDetailsActions & PropsLocale<'maxun'>
type StreamState = 'connecting' | 'active' | 'reconnecting' | 'gone' | 'unauthorized' | 'degraded'
type ControlState = 'agent' | 'human' | 'transitioning'

let humanCommandSequence = 0

const MAX_BUFFERED_EVENTS = 120

const STATE_LABELS: Record<StreamState, MaxunKey> = {
  connecting: 'connecting',
  active: 'active',
  reconnecting: 'reconnecting',
  gone: 'gone',
  unauthorized: 'unauthorized',
  degraded: 'degraded',
}

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : 'Maxun browser stream failed'
}

export function BrowserDetails({
  useProjection,
  issueStreamCapability,
  issueControlCapability,
  returnControl,
  acknowledgeObservation,
  captureScreenshot,
  closeDetails,
  t,
}: BrowserDetailsProps) {
  const projection = useProjection('maxun') as MaxunCorrelation | null | undefined
  const browserSessionId = projection?.browserSessionId
  const epoch = projection?.ownerEpoch ?? 0
  const [state, setState] = useState<StreamState>('connecting')
  const [url, setUrl] = useState(projection?.url ?? '')
  const [screenshot, setScreenshot] = useState<string | null>(null)
  const [screenshotBusy, setScreenshotBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [eventCount, setEventCount] = useState(0)
  const [hasReplayer, setHasReplayer] = useState(false)
  const [controlState, setControlState] = useState<ControlState>('agent')
  const rootRef = useRef<HTMLDivElement>(null)
  const replayerRef = useRef<Replayer | null>(null)
  const socketRef = useRef<Socket | null>(null)
  const controlSocketRef = useRef<Socket | null>(null)
  const controlCapabilityRef = useRef<MaxunBrowserControlCapability | null>(null)
  const removeFrameListenersRef = useRef<(() => void) | null>(null)
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const controlEpochRef = useRef(projection?.controlEpoch ?? 0)

  const clearFrameListeners = () => {
    removeFrameListenersRef.current?.()
    removeFrameListenersRef.current = null
  }

  const closeControlSocket = (release: boolean) => {
    clearFrameListeners()
    if (heartbeatTimerRef.current !== null) clearInterval(heartbeatTimerRef.current)
    heartbeatTimerRef.current = null
    const socket = controlSocketRef.current
    if (release && socket?.connected) socket.emit('control-release')
    socket?.disconnect()
    controlSocketRef.current = null
    controlCapabilityRef.current = null
    setControlState('agent')
  }

  const sendHumanCommand = (command: Record<string, unknown>) => {
    const socket = controlSocketRef.current
    const capability = controlCapabilityRef.current
    if (!socket?.connected || !capability) return
    humanCommandSequence += 1
    socket.emit('control-command', {
      ...command,
      commandId: `human-${Date.now()}-${humanCommandSequence}`,
      mode: 'assist',
    })
  }

  const attachHumanFrameListeners = () => {
    clearFrameListeners()
    if (!controlSocketRef.current?.connected || !rootRef.current) return
    const iframe = rootRef.current.querySelector('iframe')
    if (!(iframe instanceof HTMLIFrameElement)) return
    const document = iframe.contentDocument
    if (!document) return
    const onClick = (event: MouseEvent) => {
      const rect = iframe.getBoundingClientRect()
      const width = iframe.contentDocument?.documentElement.clientWidth || rect.width
      const height = iframe.contentDocument?.documentElement.clientHeight || rect.height
      if (rect.width <= 0 || rect.height <= 0) return
      event.preventDefault()
      sendHumanCommand({ kind: 'click', coordinates: { x: event.clientX * width / rect.width, y: event.clientY * height / rect.height } })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key === 'Unidentified') return
      event.preventDefault()
      sendHumanCommand({ kind: 'key', key: event.key })
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKeyDown, true)
    removeFrameListenersRef.current = () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }

  const takeHumanControl = async () => {
    if (!browserSessionId || controlState !== 'agent') return
    setControlState('transitioning')
    setError(null)
    try {
      const capability = await issueControlCapability(browserSessionId)
      if (!capability.capability || !capability.streamUrl) throw new Error('Maxun control capability is incomplete')
      const socket = io(`${capability.streamUrl.replace(/\/$/, '')}/${encodeURIComponent(browserSessionId)}`, {
        auth: { token: capability.capability },
        transports: ['websocket', 'polling'],
        reconnection: false,
      })
      controlCapabilityRef.current = capability
      controlSocketRef.current = socket
      socket.on('connect', () => {
        setControlState('human')
        attachHumanFrameListeners()
        heartbeatTimerRef.current = setInterval(() => socket.emit('control-heartbeat'), 30_000)
      })
      socket.on('control-result', (result: { success?: boolean; code?: string }) => {
        if (result.success === false && result.code) {
          setError(result.code === 'stale_control' ? t('controlStale') : result.code)
          if (result.code === 'stale_control' || result.code === 'control_expired') closeControlSocket(false)
        }
      })
      socket.on('connect_error', (cause) => {
        setError(messageFor(cause))
        closeControlSocket(false)
      })
    } catch (cause) {
      setControlState('agent')
      setError(t('controlError') + `: ${messageFor(cause)}`)
    }
  }

  const returnToAgent = async () => {
    if (!browserSessionId || controlState !== 'human') return
    setControlState('transitioning')
    setError(null)
    try {
      const result = await returnControl(browserSessionId)
      controlEpochRef.current = result.controlEpoch
      closeControlSocket(false)
      socketRef.current?.emit('request-refresh')
    } catch (cause) {
      setControlState('human')
      setError(t('controlError') + `: ${messageFor(cause)}`)
    }
  }

  useEffect(() => {
    return () => closeControlSocket(true)
  }, [browserSessionId])

  useEffect(() => {
    setUrl(projection?.url ?? '')
  }, [projection?.url])

  useEffect(() => {
    if (projection?.controlEpoch !== undefined) controlEpochRef.current = projection.controlEpoch
  }, [projection?.controlEpoch])

  useEffect(() => {
    if (!browserSessionId || epoch < 1) {
      setState('gone')
      return
    }

    let disposed = false
    let socket: Socket | undefined
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const pendingEvents: eventWithTime[] = []
    setState('connecting')
    setError(null)
    setScreenshot(null)
    setEventCount(0)
    setHasReplayer(false)

    const resetReplayer = () => {
      try { replayerRef.current?.pause() } catch {}
      replayerRef.current = null
      if (rootRef.current) rootRef.current.replaceChildren()
    }

    const attachEvent = (event: eventWithTime) => {
      if (disposed) return
      setEventCount(count => count + 1)
      if (event?.type === 2) {
        resetReplayer()
        pendingEvents.length = 0
        const root = rootRef.current
        if (!root) return
        try {
          const replayer = new Replayer([], { root, liveMode: true, mouseTail: false })
          replayer.startLive()
          replayer.addEvent(event)
          replayerRef.current = replayer
          setHasReplayer(true)
          setState('active')
          const controlEpoch = controlEpochRef.current
          if (controlEpoch > 0) {
            void acknowledgeObservation(browserSessionId, controlEpoch).catch(() => undefined)
          }
          setTimeout(attachHumanFrameListeners, 0)
        } catch (cause) {
          setState('degraded')
          setError(messageFor(cause))
        }
        return
      }
      const replayer = replayerRef.current
      if (replayer) {
        try { replayer.addEvent(event) } catch (cause) {
          setState('degraded')
          setError(messageFor(cause))
        }
      } else {
        if (pendingEvents.length >= MAX_BUFFERED_EVENTS) pendingEvents.shift()
        pendingEvents.push(event)
      }
    }

    void issueStreamCapability(browserSessionId, epoch).then((capability) => {
      if (disposed) return
      if (!capability.capability || !capability.streamUrl) throw new Error('Maxun stream capability is incomplete')
      socket = io(`${capability.streamUrl.replace(/\/$/, '')}/${encodeURIComponent(browserSessionId)}`, {
        auth: { token: capability.capability },
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: 6,
      })
      socketRef.current = socket
      socket.on('connect', () => {
        setState('active')
        setError(null)
        if (refreshTimer !== undefined) clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => socket?.emit('request-refresh'), 250)
      })
      socket.on('reconnect_attempt', () => setState('reconnecting'))
      socket.on('disconnect', () => setState('reconnecting'))
      socket.on('connect_error', (cause) => {
        const text = messageFor(cause)
        setState(/unauthorized|claim|epoch/i.test(text) ? 'unauthorized' : 'degraded')
        setError(text)
      })
      socket.on('rrweb-event', attachEvent)
      socket.on('urlChanged', (payload: { url?: string }) => {
        if (typeof payload?.url === 'string') setUrl(payload.url)
      })
      socket.on('browser-page-error', (payload: { message?: string }) => {
        setState('degraded')
        setError(payload?.message ?? 'The browser page failed to load')
      })
    }).catch((cause) => {
      if (disposed) return
      const text = messageFor(cause)
      setState(/unauthorized|claim|epoch/i.test(text) ? 'unauthorized' : 'degraded')
      setError(text)
    })

    return () => {
      disposed = true
      socket?.disconnect()
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      socketRef.current = null
      pendingEvents.length = 0
      setHasReplayer(false)
      resetReplayer()
    }
  }, [acknowledgeObservation, browserSessionId, epoch, issueStreamCapability])

  const takeScreenshot = async () => {
    if (!browserSessionId || epoch < 1 || screenshotBusy) return
    setScreenshotBusy(true)
    setError(null)
    try {
      const result = await captureScreenshot(browserSessionId, epoch)
      setScreenshot(result.dataUrl)
      setState('active')
    } catch (cause) {
      setError(t('screenshotError') + `: ${messageFor(cause)}`)
    } finally {
      setScreenshotBusy(false)
    }
  }

  if (!browserSessionId) return null

  return (
    <section
      className={css.root}
      data-maxun-browser-details
      data-stream-state={state}
      data-event-count={eventCount}
      data-has-replayer={hasReplayer}
    >
      <div className={css.header}>
        <div className={css.title}>{t('title')}</div>
        <span className={css.status} data-state={state}>{t(STATE_LABELS[state])}</span>
        <div className={css.actions}>
          <button type="button" className={css.button} onClick={() => void takeScreenshot()} disabled={screenshotBusy}>
            {screenshotBusy ? t('screenshotLoading') : t('screenshot')}
          </button>
          {controlState === 'human'
            ? <button type="button" className={css.button} onClick={() => void returnToAgent()}>{t('returnControl')}</button>
            : <button type="button" className={css.button} onClick={() => void takeHumanControl()} disabled={controlState === 'transitioning'}>{controlState === 'transitioning' ? t('controlConnecting') : t('takeControl')}</button>}
          <button type="button" className={css.button} onClick={closeDetails} aria-label={t('close')}>×</button>
        </div>
      </div>
      {url && <div className={css.url} title={url}>{url}</div>}
      <div className={css.viewport} aria-label={t('title')}>
        {screenshot
          ? <img className={css.screenshot} src={screenshot} alt="" data-maxun-screenshot />
          : <div ref={rootRef} className={css.replayer} data-maxun-replayer-root />}
        {!screenshot && !replayerRef.current && <div className={css.placeholder}>{error ?? t(STATE_LABELS[state])}</div>}
      </div>
      {error && <div className={css.status} role="status">{error}</div>}
    </section>
  )
}

export type BrowserDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'maxun'> & {
  openDetails: () => void
}

export function BrowserDock({ useProjection, openDetails, t }: BrowserDockProps) {
  const projection = useProjection('maxun') as MaxunCorrelation | null | undefined
  if (!projection?.browserSessionId) return null
  return (
    <div className={css.dock} data-maxun-browser-dock>
      <span className={css.dockLabel}>{t('title')} · {projection.browserStatus}</span>
      <button type="button" className={css.button} onClick={openDetails}>{t('open')}</button>
    </div>
  )
}
