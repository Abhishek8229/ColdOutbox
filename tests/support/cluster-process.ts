import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ClusterInfo } from './db-harness.ts';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
const cli = ['--conditions=@coldoutbox/source', 'tests/support/cluster-cli.ts'];

export async function prepareClusterInChild(): Promise<ClusterInfo> {
  const { stdout } = await run(process.execPath, [...cli, 'prepare'], {
    cwd: root,
    env: process.env,
    maxBuffer: 1024 * 1024,
  });
  const line = stdout.trim().split(/\r?\n/).at(-1);
  if (!line) throw new Error('Test cluster preparation printed nothing.');
  return JSON.parse(line) as ClusterInfo;
}

export async function disposeClusterInChild(info: ClusterInfo): Promise<void> {
  await run(process.execPath, [...cli, 'dispose'], {
    cwd: root,
    env: { ...process.env, COLDOUTBOX_TEST_CLUSTER: JSON.stringify(info) },
  });
}
