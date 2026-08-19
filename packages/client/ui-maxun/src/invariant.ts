/** Package-owned invariant companion for the read-only Maxun browser view. */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-client-ui-maxun'

export const name = 'client-ui-maxun-invariant'
export const inject = ['invariants']

/** No runtime invariant: the browser view owns only ephemeral React/socket state. */
const install: InvariantInstaller = () => {}

export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
