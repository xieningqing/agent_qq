export interface QueuedJob {
  id: string;
  sessionKey: string;
  task: () => Promise<void>;
}

interface SessionLane {
  tail: Promise<void>;
  pending: number;
}

/**
 * Fair per-session serial queue. Same session runs in arrival order; different
 * sessions run concurrently. The queue is bounded per session so a flood of
 * messages cannot grow memory without limit.
 */
export class SessionQueue {
  private lanes = new Map<string, SessionLane>();
  private cancelled = new Set<string>();
  private running = new Map<string, { sessionKey: string; cancel: () => void }>();
  private pendingJobs: QueuedJob[] = [];
  private readonly maxPendingPerSession: number;
  private readonly maxPendingTotal: number;

  constructor(opts?: { maxPendingPerSession?: number; maxPendingTotal?: number }) {
    this.maxPendingPerSession = opts?.maxPendingPerSession ?? 12;
    this.maxPendingTotal = opts?.maxPendingTotal ?? 256;
  }

  /** Enqueue a job. Returns false when the queue is full. */
  enqueue(
    sessionKey: string,
    id: string,
    task: () => Promise<void>,
  ): boolean {
    const lane = this.lanes.get(sessionKey);
    if (this.pendingJobs.length >= this.maxPendingTotal) {
      return false;
    }
    const currentPending = lane?.pending ?? 0;
    if (currentPending >= this.maxPendingPerSession) {
      return false;
    }
    const next = { tail: Promise.resolve(), pending: 0 };
    const target = lane ?? next;
    target.pending += 1;
    this.pendingJobs.push({ id, sessionKey, task });
    const run = target.tail.then(async () => {
      if (this.cancelled.has(id)) {
        this.cancelled.delete(id);
        target.pending = Math.max(0, target.pending - 1);
        return;
      }
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        this.cancelled.add(id);
      };
      this.running.set(id, { sessionKey, cancel });
      this.pendingJobs = this.pendingJobs.filter((job) => job.id !== id);
      try {
        await task();
      } finally {
        if (cancelled) this.cancelled.delete(id);
        this.running.delete(id);
        target.pending = Math.max(0, target.pending - 1);
        const existing = this.lanes.get(sessionKey);
        if (existing === target && target.pending <= 0) this.lanes.delete(sessionKey);
      }
    });
    target.tail = run.catch(() => {});
    this.lanes.set(sessionKey, target);
    return true;
  }

  /** Cancel the currently running job for a session or a specific pending job id. */
  cancel(sessionKey: string, jobId?: string): boolean {
    let hit = false;
    if (jobId) {
      if (this.cancelled.has(jobId) || this.running.has(jobId)) {
        this.cancelled.add(jobId);
        hit = true;
      }
      return hit;
    }
    for (const [id, entry] of this.running) {
      if (entry.sessionKey === sessionKey) {
        entry.cancel();
        hit = true;
      }
    }
    for (const job of this.pendingJobs) {
      if (job.sessionKey === sessionKey && !this.cancelled.has(job.id)) {
        this.cancelled.add(job.id);
        hit = true;
      }
    }
    return hit;
  }

  isCancelled(id: string): boolean {
    return this.cancelled.has(id);
  }

  pendingCount(sessionKey?: string): number {
    if (!sessionKey) return this.pendingJobs.length;
    const lane = this.lanes.get(sessionKey);
    return lane ? lane.pending : 0;
  }
}
