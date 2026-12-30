// Prisma CLI configuration (generate, migrate, studio). Every CLI call passes
// `--config <this file>`; see apps/api/src/scripts/migrate.ts.
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    // Migrations need a direct (non-pooled) connection. On Neon that is DATABASE_DIRECT_URL;
    // otherwise DATABASE_URL. `prisma generate` needs neither, so both may be unset.
    url: process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL,
  },
});
