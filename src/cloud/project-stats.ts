import type { RoutingStatsSource } from "../core/routing/stats/routing-stats.js";

/**
 * Routing statistics per project (isolation: one tenant's failures, latencies and cut-offs
 * never move another tenant's routing). Sources are created on a project's first routed
 * request and the least recently used are dropped beyond `max`; a project with too few
 * samples falls back to the catalogue's tier priors, like a fresh self-hosted gateway.
 */
export class ProjectStats {
  readonly #sources = new Map<string, RoutingStatsSource>();

  constructor(
    private readonly create: (projectId: string) => RoutingStatsSource,
    private readonly max = 5_000,
  ) {}

  for(projectId: string): RoutingStatsSource {
    let s = this.#sources.get(projectId);
    if (s) this.#sources.delete(projectId);
    else s = this.create(projectId);
    this.#sources.set(projectId, s);
    if (this.#sources.size > this.max) {
      const [oldest, source] = this.#sources.entries().next().value as [string, RoutingStatsSource];
      this.#sources.delete(oldest);
      void source.stop();
    }
    return s;
  }

  /** Forget a project (deleted). */
  drop(projectId: string): void {
    const s = this.#sources.get(projectId);
    this.#sources.delete(projectId);
    void s?.stop();
  }

  get size(): number {
    return this.#sources.size;
  }

  async stop(): Promise<void> {
    await Promise.allSettled([...this.#sources.values()].map((s) => s.stop()));
    this.#sources.clear();
  }
}
