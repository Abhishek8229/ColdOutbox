import type { FullConfig } from '@playwright/test';
import { startStack } from '../support/stack.ts';

export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error('playwright.config.ts must set use.baseURL');
  const stack = await startStack({ port: Number(new URL(baseURL).port), logLevel: 'warn' });
  return async () => {
    const codes = await stack.stop('signal');
    await stack.dispose();
    if (codes.api !== 0 || codes.worker !== 0) {
      throw new Error(
        `Processes did not stop cleanly: ${JSON.stringify(codes)}\n${stack.api.output()}\n${stack.worker.output()}`,
      );
    }
  };
}
