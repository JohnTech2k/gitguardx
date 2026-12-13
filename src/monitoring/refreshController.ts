export type RefreshTrigger =
  | 'startup'
  | 'manual'
  | 'fetch'
  | 'workspace'
  | 'editor'
  | 'file-save'
  | 'file-change'
  | 'git-meta'
  | 'config';

export interface RefreshExecutionRequest {
  readonly trigger: RefreshTrigger;
  readonly sequence: number;
}

/**
 * Coordinates debounced and coalesced Git refreshes without overlapping runs.
 */
export class RefreshController {
  private timer: NodeJS.Timeout | undefined;
  private isDisposed = false;
  private isRunning = false;
  private pendingFollowUpTrigger: RefreshTrigger | null = null;
  private sequenceCounter = 0;
  private lastWorkspacePath: string | undefined;

  public constructor(
    private readonly executeRefresh: (request: RefreshExecutionRequest) => Promise<void>,
    private readonly debounceMs: number = 400,
  ) {}

  public get currentSequence(): number {
    return this.sequenceCounter;
  }

  public setActiveWorkspacePath(workspacePath: string | undefined): void {
    this.lastWorkspacePath = workspacePath;
  }

  /**
   * Triggers refresh only when the active editor's workspace folder actually changes.
   */
  public notifyEditorWorkspaceChanged(workspacePath: string | undefined): boolean {
    if (workspacePath === this.lastWorkspacePath) {
      return false;
    }
    this.lastWorkspacePath = workspacePath;
    this.schedule('editor');
    return true;
  }

  public schedule(trigger: RefreshTrigger): void {
    if (this.isDisposed) {
      return;
    }

    if (this.timer) {
      clearTimeout(this.timer);
    }

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runNow(trigger);
    }, this.debounceMs);
  }

  public async runNow(trigger: RefreshTrigger): Promise<void> {
    if (this.isDisposed) {
      return;
    }

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    if (this.isRunning) {
      // Preserve explicit fetch/manual triggers over passive background triggers.
      if (this.pendingFollowUpTrigger !== 'fetch') {
        this.pendingFollowUpTrigger = trigger;
      }
      return;
    }

    this.isRunning = true;
    const sequence = ++this.sequenceCounter;

    try {
      await this.executeRefresh({ trigger, sequence });
    } finally {
      this.isRunning = false;
      const followUp = this.pendingFollowUpTrigger;
      this.pendingFollowUpTrigger = null;
      if (followUp && !this.isDisposed) {
        void this.runNow(followUp);
      }
    }
  }

  public dispose(): void {
    this.isDisposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingFollowUpTrigger = null;
  }
}
