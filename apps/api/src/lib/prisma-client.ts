import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * A PrismaClient on the node-postgres driver adapter. Kept free of app config so the test
 * harness and scripts can open clients for other databases.
 *
 * The URL may carry the parameters the Prisma 6 engine understood:
 * - `schema`: tables live in this Postgres schema (the test harness uses one per test file);
 * - `connection_limit`: pool size (node-postgres defaults to 10);
 * - `connect_timeout`: seconds to wait for a connection (default 10).
 */
export function createPrismaClient(url: string): PrismaClient {
  const params = new URL(url).searchParams;
  const schema = params.get('schema') ?? undefined;
  const max = Number(params.get('connection_limit')) || undefined;
  const timeoutMs = (Number(params.get('connect_timeout')) || 10) * 1000;
  const adapter = new PrismaPg(
    {
      connectionString: url,
      max,
      // node-postgres waits forever by default; fail instead, so start-up can retry.
      connectionTimeoutMillis: timeoutMs,
      // Keep idle connections for 5 minutes like the Prisma 6 engine did (node-postgres: 10 s),
      // so a quiet API doesn't reconnect for every request.
      idleTimeoutMillis: 300_000,
      // Raw SQL is unqualified, so point the search path at the schema as well. Only for a
      // non-default schema: poolers such as Neon's reject the `options` startup parameter, and
      // `?schema=public`, common in Prisma URLs, is already the default search path.
      ...(schema && schema !== 'public' && { options: `-c search_path="${schema}"` }),
    },
    { schema },
  );
  return new PrismaClient({ adapter });
}
