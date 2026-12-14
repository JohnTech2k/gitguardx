import { CleanupResult } from '../repositories/types';
import { CollaborationService } from '../services/collaborationService';

/**
 * Periodically marks stale presence idle/offline and purges expired activity safely without overlapping runs.
 */
export class CleanupScheduler {
  private timer: NodeJS.Timeout | undefined;
  private isRunning = false;

  public constructor(
    private readonly collaborationService: CollaborationService,
    private readonly intervalSeconds: number,
  ) {}

  public start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalSeconds * 1000);
    this.timer.unref();
  }

  public async runOnce(now?: Date): Promise<CleanupResult | null> {
    if (this.isRunning) {
      return null;
    }
    this.isRunning = true;
    try {
      return await this.collaborationService.runCleanupCycle(now);
    } finally {
      this.isRunning = false;
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
