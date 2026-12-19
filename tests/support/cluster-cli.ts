/**
 * Prepare or dispose a test cluster from a separate Node process.
 *
 *   node --conditions=@coldoutbox/source tests/support/cluster-cli.ts prepare
 *     prints one JSON line describing the cluster
 *   COLDOUTBOX_TEST_CLUSTER='<json>' node ... cluster-cli.ts dispose
 *
 * Test runners call this instead of importing workspace packages into their own
 * setup hooks, whose module loaders do not all honour custom export conditions.
 */
import { adminUrlFromEnv, disposeTestCluster, prepareTestCluster, type ClusterInfo } from './db-harness.ts';

const command = process.argv[2];

if (command === 'prepare') {
  const info = await prepareTestCluster(adminUrlFromEnv());
  process.stdout.write(`${JSON.stringify(info)}\n`);
} else if (command === 'dispose') {
  const raw = process.env.COLDOUTBOX_TEST_CLUSTER;
  if (!raw) throw new Error('COLDOUTBOX_TEST_CLUSTER is not set.');
  await disposeTestCluster(JSON.parse(raw) as ClusterInfo);
} else {
  console.error('Usage: cluster-cli.ts prepare | dispose');
  process.exitCode = 2;
}
