import type { TestProject } from 'vitest/node';
import { disposeClusterInChild, prepareClusterInChild } from './cluster-process.ts';
import type { ClusterInfo } from './db-harness.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    testCluster: ClusterInfo;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const info = await prepareClusterInChild();
  project.provide('testCluster', info);
  return () => disposeClusterInChild(info);
}
