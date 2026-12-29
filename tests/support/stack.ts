/**
 * Start the built API and worker against a fresh test database, the way an
 * operator would run them. Used by the smoke tests and the browser tests.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createDatabaseInChild,
  disposeClusterInChild,
  prepareClusterInChild,
  type ChildDatabase,
} from './cluster-process.ts';
import type { ClusterInfo } from './db-harness.ts';
import {
  crash,
  repoRoot,
  requestStop,
  startProcess,
  waitForReady,
  type StartedProcess,
  type StopMethod,
} from './processes.ts';

export const BUILT_API = 'apps/api/dist/main.js';
export const BUILT_WORKER = 'apps/worker/dist/main.js';
export const BUILT_WEB = 'apps/web/dist/index.html';

export function assertBuilt(): void {
  const missing = [BUILT_API, BUILT_WORKER, BUILT_WEB].filter((path) => !existsSync(resolve(repoRoot, path)));
  if (missing.length > 0) throw new Error(`Run pnpm build first. Missing: ${missing.join(', ')}`);
}

export interface Stack {
  cluster: ClusterInfo;
  database: ChildDatabase;
  api: StartedProcess;
  worker: StartedProcess;
  baseUrl: string;
  stop(method?: StopMethod): Promise<{ api: number | null; worker: number | null }>;
  dispose(): Promise<void>;
}

export async function startStack(options: {
  port: number;
  logLevel?: string;
  /** Extra API settings, for example the test sign-in issuer. */
  apiEnv?: Record<string, string>;
  /** Extra worker settings, for example fixed DNS answers. */
  workerEnv?: Record<string, string>;
}): Promise<Stack> {
  assertBuilt();
  const cluster = await prepareClusterInChild();
  try {
    const database = await createDatabaseInChild(cluster);
    const common = {
      APP_ENV: 'test',
      LOG_LEVEL: options.logLevel ?? 'info',
      DATABASE_URL: database.url,
      COLDOUTBOX_VERSION: 'smoke',
      SHUTDOWN_TIMEOUT_MS: '15000',
    };
    const worker = startProcess({
      entry: BUILT_WORKER,
      env: {
        ...common,
        WORKER_POLL_INTERVAL_SECONDS: '0.5',
        WORKER_HEARTBEAT_SECONDS: '2',
        WORKER_MONITOR_INTERVAL_SECONDS: '5',
        ...options.workerEnv,
      },
    });
    const api = startProcess({
      entry: BUILT_API,
      env: { ...common, API_HOST: '127.0.0.1', API_PORT: String(options.port), ...options.apiEnv },
    });
    try {
      await Promise.all([waitForReady(worker), waitForReady(api)]);
    } catch (err) {
      crash(worker);
      crash(api);
      throw err;
    }

    let stopped: Promise<{ api: number | null; worker: number | null }> | undefined;
    return {
      cluster,
      database,
      api,
      worker,
      baseUrl: `http://127.0.0.1:${String(options.port)}`,
      stop(method = 'signal') {
        stopped ??= (async () => {
          requestStop(api, method);
          requestStop(worker, method);
          const [apiCode, workerCode] = await Promise.all([api.exited, worker.exited]);
          return { api: apiCode, worker: workerCode };
        })();
        return stopped;
      },
      async dispose() {
        for (const child of [api, worker]) {
          if (child.child.exitCode === null && child.child.signalCode === null) crash(child);
          await child.exited;
        }
        await disposeClusterInChild(cluster);
      },
    };
  } catch (err) {
    await disposeClusterInChild(cluster);
    throw err;
  }
}
