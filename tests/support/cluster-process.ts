import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ClusterInfo } from './db-harness.ts';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
const cli = ['--conditions=@coldoutbox/source', 'tests/support/cluster-cli.ts'];

async function lastJsonLine<T>(args: string[], env: NodeJS.ProcessEnv): Promise<T> {
  const { stdout } = await run(process.execPath, [...cli, ...args], { cwd: root, env, maxBuffer: 1024 * 1024 });
  const line = stdout.trim().split(/\r?\n/).at(-1);
  if (!line) throw new Error(`cluster-cli ${args.join(' ')} printed nothing.`);
  return JSON.parse(line) as T;
}

export function prepareClusterInChild(): Promise<ClusterInfo> {
  return lastJsonLine<ClusterInfo>(['prepare'], process.env);
}

export interface ChildDatabase {
  name: string;
  url: string;
  migrationUrl: string;
}

export function createDatabaseInChild(info: ClusterInfo): Promise<ChildDatabase> {
  return lastJsonLine<ChildDatabase>(['create-database'], {
    ...process.env,
    COLDOUTBOX_TEST_CLUSTER: JSON.stringify(info),
  });
}

export async function disposeClusterInChild(info: ClusterInfo): Promise<void> {
  await run(process.execPath, [...cli, 'dispose'], {
    cwd: root,
    env: { ...process.env, COLDOUTBOX_TEST_CLUSTER: JSON.stringify(info) },
  });
}
