/** Package-owned invariant companion for `@deepseek-ai/dsh-tool-maxun`. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-tool-maxun'

/** Cordis companion plugin name. */
export const name = 'tool-maxun-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this host-side adapter has no independent lifecycle stream;
 * Maxun owns the durable robot and run relations it invokes.
 */
const install: InvariantInstaller = () => {}

/** Register this package's invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
