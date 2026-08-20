/** Goal 4 browser half: an ephemeral, read-only Maxun stream in the details panel. */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-tool-maxun/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { BrowserDetailsActions } from './BrowserDetails.tsx'
import { BrowserDetails, BrowserDock } from './BrowserDetails.tsx'
import { en, zh, type MaxunKey } from './locales.ts'

export { BrowserDetails, BrowserDock } from './BrowserDetails.tsx'
export type { BrowserDetailsActions } from './BrowserDetails.tsx'
export type { MaxunKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Copy owned by the read-only Maxun browser view. */
    maxun: MaxunKey
  }
}

const NS = 'maxun'

async function unwrap<T>(result: RemoteResult<T>): Promise<T> {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

export const inject = ['slots', 'remote', 'remote.maxunBrowser', 'layout', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ui-maxun: dictionaries')

  ctx.slots.inject('conversation.details.browser', () => ctx.slots.register({
    name: 'conversation.details.browser',
    locale: NS,
    inject: (sessionId): BrowserDetailsActions => ({
      issueStreamCapability: async (browserSessionId, epoch) => unwrap(
        await ctx.remote.maxunBrowser.streamCapability(sessionId, { browserSessionId, epoch }),
      ),
      issueControlCapability: async browserSessionId => unwrap(
        await ctx.remote.maxunBrowser.controlCapability(sessionId, { browserSessionId, actor: 'human' }),
      ),
      returnControl: async browserSessionId => unwrap(await ctx.remote.maxunBrowser.returnControl(sessionId, { browserSessionId })),
      acknowledgeObservation: async (browserSessionId, controlEpoch) => unwrap(
        await ctx.remote.maxunBrowser.ackObservation(sessionId, { browserSessionId, controlEpoch }),
      ),
      captureScreenshot: async (browserSessionId, epoch) => unwrap(
        await ctx.remote.maxunBrowser.screenshot(sessionId, { browserSessionId, epoch }),
      ),
      closeDetails: () => ctx.layout.closeDetails(),
    }),
  }, BrowserDetails))

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'maxun-browser',
    order: 20,
    locale: NS,
    inject: (): { openDetails: () => void } => ({
      openDetails: () => ctx.layout.openDetails(),
    }),
  }, BrowserDock))
}
