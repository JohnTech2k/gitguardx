import { execFile, ExecException } from 'node:child_process';

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly notFound: boolean;
  readonly timedOut?: boolean;
}

export interface GitRunOptions {
  readonly timeoutMs?: number;
}

export interface IGitExecutor {
  run(args: readonly string[], cwd: string, options?: GitRunOptions): Promise<GitCommandResult>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

/**
 * Redacts embedded credentials from remote URLs before displaying Git error text.
 */
export function sanitizeGitMessage(message: string): string {
  return message.replace(/(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1***:***@').trim();
}

/**
 * Executes Git CLI commands safely using child_process.execFile (no shell interpolation).
 */
export class NodeGitExecutor implements IGitExecutor {
  public run(
    args: readonly string[],
    cwd: string,
    options?: GitRunOptions,
  ): Promise<GitCommandResult> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return new Promise((resolve) => {
      execFile(
        'git',
        [...args],
        {
          cwd,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
          env: {
            ...process.env,
            LC_ALL: 'C',
            GIT_TERMINAL_PROMPT: '0',
          },
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({
              exitCode: 0,
              stdout: stdout ?? '',
              stderr: sanitizeGitMessage(stderr ?? ''),
              notFound: false,
              timedOut: false,
            });
            return;
          }

          const nodeError = error as ExecException & NodeJS.ErrnoException;

          if (nodeError.code === 'ENOENT') {
            resolve({
              exitCode: 127,
              stdout: stdout ?? '',
              stderr: sanitizeGitMessage(stderr ?? error.message),
              notFound: true,
              timedOut: false,
            });
            return;
          }

          const timedOut = Boolean(nodeError.killed && nodeError.signal === 'SIGTERM');
          const exitCode = typeof nodeError.code === 'number' ? nodeError.code : 1;
          const fallbackMessage = timedOut
            ? `Git command timed out after ${timeoutMs}ms`
            : error.message;

          resolve({
            exitCode,
            stdout: stdout ?? '',
            stderr: sanitizeGitMessage(stderr || fallbackMessage),
            notFound: false,
            timedOut,
          });
        },
      );
    });
  }
}
