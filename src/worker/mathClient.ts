import type { MathParams, ModelId, RegionFilter, TimeWindow } from '../core/types';
import type {
  WorkerComputeRequest,
  WorkerComputeResponse,
  WorkerGetThreadRequest,
  WorkerGetThreadResponse,
  WorkerResponse,
} from './math.worker';

export class MathWorkerClient {
  private worker: Worker;
  private seq = 0;
  private computeResolvers = new Map<number, (res: WorkerComputeResponse) => void>();
  private threadResolvers = new Map<number, (res: WorkerGetThreadResponse) => void>();

  constructor() {
    this.worker = new Worker(new URL('./math.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const res = e.data;
      if (res.type === 'getThread') {
        const resolve = this.threadResolvers.get(res.requestId);
        if (resolve) {
          this.threadResolvers.delete(res.requestId);
          resolve(res);
        }
        return;
      }
      const resolve = this.computeResolvers.get(res.requestId);
      if (resolve) {
        this.computeResolvers.delete(res.requestId);
        resolve(res);
      }
    };
  }

  compute(input: {
    reloadFromDb: boolean;
    query: string;
    window: TimeWindow;
    region: RegionFilter;
    model: ModelId;
    params: MathParams;
    limit?: number;
  }): Promise<WorkerComputeResponse> {
    const requestId = ++this.seq;
    const req: WorkerComputeRequest = {
      type: 'compute',
      requestId,
      reloadFromDb: input.reloadFromDb,
      query: input.query,
      window: input.window,
      region: input.region,
      model: input.model,
      params: input.params,
      limit: input.limit ?? 50,
    };

    return new Promise((resolve) => {
      this.computeResolvers.set(requestId, resolve);
      this.worker.postMessage(req);
    });
  }

  getThread(
    eventIds: string[],
    reloadFromDb = false,
  ): Promise<WorkerGetThreadResponse> {
    const requestId = ++this.seq;
    const req: WorkerGetThreadRequest = {
      type: 'getThread',
      requestId,
      eventIds,
      reloadFromDb,
    };

    return new Promise((resolve) => {
      this.threadResolvers.set(requestId, resolve);
      this.worker.postMessage(req);
    });
  }

  dispose(): void {
    this.worker.terminate();
    this.computeResolvers.clear();
    this.threadResolvers.clear();
  }
}
