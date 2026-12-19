/**
 * Prepare or dispose test databases from a separate Node process.
 *
 *   node --conditions=@coldoutbox/source tests/support/cluster-cli.ts prepare
 *     prints one JSON line describing a new cluster (roles and migrated template)
 *   COLDOUTBOX_TEST_CLUSTER='<json>' node ... cluster-cli.ts create-database
 *     prints one JSON line with a fresh migrated database's URLs
 *   COLDOUTBOX_TEST_CLUSTER='<json>' node ... cluster-cli.ts dispose
 *     drops every database and role the cluster created
 *
 * Test runners call this instead of importing workspace packages into their own
 * setup hooks, whose module loaders do not all honour custom export conditions.
 */
import {
  adminUrlFromEnv,
  createTestDatabase,
  disposeTestCluster,
  prepareTestCluster,
  type ClusterInfo,
} from './db-harness.ts';

const command = process.argv[2];

function clusterFromEnv(): ClusterInfo {
  const raw = process.env.COLDOUTBOX_TEST_CLUSTER;
  if (!raw) throw new Error('COLDOUTBOX_TEST_CLUSTER is not set.');
  return JSON.parse(raw) as ClusterInfo;
}

if (command === 'prepare') {
  const info = await prepareTestCluster(adminUrlFromEnv());
  process.stdout.write(`${JSON.stringify(info)}\n`);
} else if (command === 'create-database') {
  const { name, url, migrationUrl } = await createTestDatabase(clusterFromEnv());
  process.stdout.write(`${JSON.stringify({ name, url, migrationUrl })}\n`);
} else if (command === 'dispose') {
  await disposeTestCluster(clusterFromEnv());
} else {
  console.error('Usage: cluster-cli.ts prepare | create-database | dispose');
  process.exitCode = 2;
}
