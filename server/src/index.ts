import { NodeGitHubTokenVerifier } from './auth/githubTokenVerifier';
import { SessionService } from './auth/sessionService';
import { parseServerConfig } from './config/env';
import { createTeamHttpServer } from './http/server';
import { PostgresTeamRepository, createPgPool } from './repositories/postgresTeamRepository';
import { redactSecrets } from './security/secrets';
import { CleanupScheduler } from './services/cleanupScheduler';
import { CollaborationService } from './services/collaborationService';
import { WorkspaceService } from './services/workspaceService';
import { TeamWebSocketGateway } from './ws/teamWebSocketGateway';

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
  const collaborationService = new CollaborationService(repository, config);

  let wsGateway: TeamWebSocketGateway | undefined;

  const server = createTeamHttpServer({
    config,
    repository,
    sessionService,
    workspaceService,
    collaborationService,
    onMemberAccessRevoked: (workspaceId, developerId, reason) => {
      wsGateway?.disconnectMemberSockets(workspaceId, developerId, reason);
    },
  });

  wsGateway = new TeamWebSocketGateway(
    server,
    config,
    sessionService,
    collaborationService,
  );

  const cleanupScheduler = new CleanupScheduler(
    collaborationService,
    config.cleanupIntervalSeconds,
  );
  cleanupScheduler.start();

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => {
      console.log(
        `GuitGuardX team server listening on http://${config.host}:${config.port} (env=${config.nodeEnv})`,
      );
      resolve();
    });
  });

  const shutdown = async (): Promise<void> => {
    cleanupScheduler.stop();
    await wsGateway?.close();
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
