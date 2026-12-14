import { NodeGitHubTokenVerifier } from './auth/githubTokenVerifier';
import { SessionService } from './auth/sessionService';
import { parseServerConfig } from './config/env';
import { createTeamHttpServer } from './http/server';
import { PostgresTeamRepository, createPgPool } from './repositories/postgresTeamRepository';
import { redactSecrets } from './security/secrets';
import { WorkspaceService } from './services/workspaceService';

async function bootstrap(): Promise<void> {
  const config = parseServerConfig(process.env, { requireDatabaseUrl: true });
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required.');
  }

  const pool = createPgPool(config.databaseUrl, config.databaseSsl);
  const repository = new PostgresTeamRepository(pool);
  const githubVerifier = new NodeGitHubTokenVerifier();
  const sessionService = new SessionService(
    repository,
    githubVerifier,
    config.sessionSigningSecret,
    config.sessionTtlSeconds,
  );
  const workspaceService = new WorkspaceService(repository);

  const server = createTeamHttpServer({
    config,
    repository,
    sessionService,
    workspaceService,
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => {
      console.log(
        `GuitGuardX team server listening on http://${config.host}:${config.port} (env=${config.nodeEnv})`,
      );
      resolve();
    });
  });

  const shutdown = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  };

  process.on('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
}

bootstrap().catch((error: unknown) => {
  const msg = error instanceof Error ? redactSecrets(error.message) : 'Server startup failed.';
  console.error('Startup failed:', msg);
  process.exitCode = 1;
});
