import type { MathParams, ModelId, RegionFilter, TimeWindow } from '../core/types';
import type { WorkerComputeRequest, WorkerComputeResponse } from './math.worker';

export class MathWorkerClient {
  private worker: Worker;
  private seq = 0;
  private resolvers = new Map<number, (res: WorkerComputeResponse) => void>();

  constructor() {
    this.worker = new Worker(new URL('./math.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (e: MessageEvent<WorkerComputeResponse>) => {
      const res = e.data;
      const resolve = this.resolvers.get(res.requestId);
      if (resolve) {
        this.resolvers.delete(res.requestId);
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
      this.resolvers.set(requestId, resolve);
      this.worker.postMessage(req);
    });
  }

  dispose(): void {
    this.worker.terminate();
    this.resolvers.clear();
  }
}
