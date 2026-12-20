export type QueuedTaskNavigation<T> = {
  requestId: number;
  target: T;
};

export class TaskNavigationQueue<T> {
  private sequence = 0;
  private activeRequestId: number | null = null;
  private latestTarget: T | null = null;

  enqueue(target: T): QueuedTaskNavigation<T> | null {
    if (this.activeRequestId !== null) {
      this.latestTarget = target;
      return null;
    }
    const requestId = ++this.sequence;
    this.activeRequestId = requestId;
    this.latestTarget = null;
    return { requestId, target };
  }

  isCurrent(requestId: number) {
    return this.activeRequestId === requestId;
  }

  takeLatest(): T | null {
    const target = this.latestTarget;
    this.latestTarget = null;
    return target;
  }

  cancel(requestId: number) {
    if (this.activeRequestId !== requestId) return;
    this.activeRequestId = null;
    this.latestTarget = null;
  }

  complete(requestId: number) {
    if (this.activeRequestId !== requestId) return false;
    this.activeRequestId = null;
    return true;
  }

  reset() {
    this.activeRequestId = null;
    this.latestTarget = null;
  }
}
