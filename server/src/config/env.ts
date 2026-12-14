export type NodeEnvironment = 'development' | 'test' | 'production';
export type DatabaseSslMode = 'disable' | 'require' | 'verify-full';

export interface ServerConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly port: number;
  readonly host: string;
  readonly databaseUrl: string | null;
  readonly databaseSsl: DatabaseSslMode;
  readonly sessionSigningSecret: string;
  readonly sessionTtlSeconds: number;
  readonly allowInsecureHttp: boolean;
  readonly trustProxyHttps: boolean;
  readonly heartbeatIntervalSeconds: number;
  readonly presenceIdleSeconds: number;
  readonly presenceTtlSeconds: number;
  readonly activityRetentionHours: number;
  readonly cleanupIntervalSeconds: number;
  readonly wsMaxPayloadBytes: number;
  readonly wsMaxMessagesPerWindow: number;
}

export interface ConfigParseOptions {
  readonly requireDatabaseUrl?: boolean;
}

const MIN_SIGNING_SECRET_LENGTH = 32;
const KNOWN_PLACEHOLDER_SECRET = 'replace_with_at_least_32_random_characters_in_production';

function parseBoolean(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`Invalid boolean configuration value: "${raw}"`);
}

function parseIntInRange(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer.`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return value;
}

/**
 * Parses and validates backend runtime environment variables.
 */
export function parseServerConfig(
  env: NodeJS.ProcessEnv,
  options: ConfigParseOptions = {},
): ServerConfig {
  const rawNodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  if (rawNodeEnv !== 'development' && rawNodeEnv !== 'test' && rawNodeEnv !== 'production') {
    throw new Error('NODE_ENV must be one of development, test, or production.');
  }
  const nodeEnv: NodeEnvironment = rawNodeEnv;

  const port = parseIntInRange(env.PORT, 8787, 1, 65535, 'PORT');
  const host = (env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';

  const databaseUrl = env.DATABASE_URL?.trim() || null;
  if (options.requireDatabaseUrl && !databaseUrl) {
    throw new Error('DATABASE_URL is required when running with PostgreSQL.');
  }
  if (databaseUrl && !/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    throw new Error('DATABASE_URL must start with postgres:// or postgresql://.');
  }

  const rawSsl = (env.DATABASE_SSL ?? 'disable').trim().toLowerCase();
  if (rawSsl !== 'disable' && rawSsl !== 'require' && rawSsl !== 'verify-full') {
    throw new Error('DATABASE_SSL must be one of disable, require, or verify-full.');
  }
  const databaseSsl: DatabaseSslMode = rawSsl;

  const sessionSigningSecret = (env.SESSION_SIGNING_SECRET ?? '').trim();
  if (sessionSigningSecret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `SESSION_SIGNING_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters long.`,
    );
  }
  if (nodeEnv === 'production' && sessionSigningSecret === KNOWN_PLACEHOLDER_SECRET) {
    throw new Error('SESSION_SIGNING_SECRET cannot use the example placeholder in production.');
  }

  const sessionTtlSeconds = parseIntInRange(
    env.SESSION_TTL_SECONDS,
    3600,
    60,
    86400,
    'SESSION_TTL_SECONDS',
  );

  const allowInsecureHttp = parseBoolean(
    env.ALLOW_INSECURE_HTTP,
    nodeEnv !== 'production',
  );
  const trustProxyHttps = parseBoolean(env.TRUST_PROXY_HTTPS, false);

  if (nodeEnv === 'production' && allowInsecureHttp) {
    throw new Error('ALLOW_INSECURE_HTTP cannot be true in production.');
  }

  const heartbeatIntervalSeconds = parseIntInRange(
    env.HEARTBEAT_INTERVAL_SECONDS,
    30,
    5,
    300,
    'HEARTBEAT_INTERVAL_SECONDS',
  );
  const presenceIdleSeconds = parseIntInRange(
    env.PRESENCE_IDLE_SECONDS,
    120,
    10,
    3600,
    'PRESENCE_IDLE_SECONDS',
  );
  const presenceTtlSeconds = parseIntInRange(
    env.PRESENCE_TTL_SECONDS,
    300,
    15,
    3600,
    'PRESENCE_TTL_SECONDS',
  );
  const activityRetentionHours = parseIntInRange(
    env.ACTIVITY_RETENTION_HOURS,
    24,
    1,
    168,
    'ACTIVITY_RETENTION_HOURS',
  );
  const cleanupIntervalSeconds = parseIntInRange(
    env.CLEANUP_INTERVAL_SECONDS,
    60,
    5,
    3600,
    'CLEANUP_INTERVAL_SECONDS',
  );
  const wsMaxPayloadBytes = parseIntInRange(
    env.WS_MAX_PAYLOAD_BYTES,
    16384,
    1024,
    65536,
    'WS_MAX_PAYLOAD_BYTES',
  );
  const wsMaxMessagesPerWindow = parseIntInRange(
    env.WS_MAX_MESSAGES_PER_WINDOW,
    30,
    5,
    300,
    'WS_MAX_MESSAGES_PER_WINDOW',
  );

  return {
    nodeEnv,
    port,
    host,
    databaseUrl,
    databaseSsl,
    sessionSigningSecret,
    sessionTtlSeconds,
    allowInsecureHttp,
    trustProxyHttps,
    heartbeatIntervalSeconds,
    presenceIdleSeconds,
    presenceTtlSeconds,
    activityRetentionHours,
    cleanupIntervalSeconds,
    wsMaxPayloadBytes,
    wsMaxMessagesPerWindow,
  };
}
