export class WorkerPool {
  private readonly pendingTasks: Array<() => Promise<void>> = [];

  enqueue(task: () => Promise<void>): void {
    this.pendingTasks.push(task);
  }

  size(): number {
    return this.pendingTasks.length;
  }
}
