import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

const preset = clientBundle('@deepseek-ai/dsh-client-ui-maxun', ['lib/types/index.js', 'lib/types/invariant.js'])
const socketIoBrowserEntry = fileURLToPath(new URL('./node_modules/socket.io-client/dist/socket.io.esm.min.js', import.meta.url))

type ConfigInput = Parameters<typeof preset>[0]

export default (input: ConfigInput): UserConfig[] => preset(input).map((config) => ({
  ...config,
  resolve: {
    ...config.resolve,
    alias: {
      ...config.resolve?.alias,
      // The package's browser dist avoids engine.io's Node transport exports,
      // which otherwise leave node:process/node:net in the loader bundle.
      'socket.io-client': [socketIoBrowserEntry],
    },
  },
  plugins: [
    ...(config.plugins ?? []),
    {
      name: 'ui-maxun-browser-socket-entry',
      resolveId(source: string) {
        return source === 'socket.io-client' ? socketIoBrowserEntry : null
      },
    },
  ],
}))
