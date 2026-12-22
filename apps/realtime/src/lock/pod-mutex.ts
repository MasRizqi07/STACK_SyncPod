/**
 * Serializes asynchronous operations per podId so timer expiry, PAUSE/RESUME/SKIP/END,
 * and pod:leave transitions never interleave (PHASES_3-9.md C1.6b).
 */
export class PodMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  public runExclusive<T>(podId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(podId) ?? Promise.resolve();

    const next = previous
      .catch(() => undefined)
      .then(() => task());

    const cleanup = next.finally(() => {
      if (this.tails.get(podId) === cleanup) {
        this.tails.delete(podId);
      }
    });

    this.tails.set(podId, cleanup);
    return next;
  }

  public activeCount(): number {
    return this.tails.size;
  }
}
