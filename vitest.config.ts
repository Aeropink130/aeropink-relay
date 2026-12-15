import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      include: [
        'src/core/states.ts',
        'src/security/**/*.ts',
        'src/sessions/**/*.ts',
        'src/hooks/events.ts',
        'src/hooks/install.ts',
        'src/hooks/dedupe.ts',
        'src/usage/**/*.ts',
        'src/acp/jsonrpc.ts',
        'src/acp/result.ts',
        'src/acp/permission.ts',
        'src/acp/capabilities.ts',
        'src/acp/updates.ts',
        'src/shared/**/*.ts',
        'src/runtime/shared-session.ts',
        'src/terminal/policy.ts',
        'src/telegram/dispatch.ts',
        'src/telegram/parse.ts',
        'src/telegram/poll.ts',
        'src/telegram/api.ts',
        'src/storage/store.ts',
        'src/coordinator/lock.ts',
        'src/coordinator/hub.ts',
        'src/coordinator/protocol.ts',
        'src/runtime/control.ts',
      ],
      thresholds: {
        lines: 90,
        functions: 90,
        statements: 90,
        branches: 90,
      },
    },
  },
});
