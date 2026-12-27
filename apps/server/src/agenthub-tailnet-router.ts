/**
 * Tailnet route verification, single-flight probe gating, and cooldown tracking
 * for `AgentHubGatewayClient`.
 * Author: Tanner
 */
import { tailnetOrigin } from './agenthub-client-helpers.js';

export const TAILNET_RETRY_MS = 60_000;

export interface TailnetRouteGate {
  allowed: boolean;
  releaseProbe: boolean;
}

export class TailnetRouteTracker {
  private readonly retryAt = new Map<string, number>();
  private readonly probing = new Set<string>();
  private readonly verifiedRoutes = new Set<string>();

  constructor(
    private readonly getEpoch: () => number,
    private readonly retryMs = TAILNET_RETRY_MS,
  ) {}

  public clear(): void {
    this.retryAt.clear();
    this.verifiedRoutes.clear();
    this.probing.clear();
  }

  public tryAcquire(route: string, method: string): TailnetRouteGate {
    const retryUntil = this.retryAt.get(route);
    if (retryUntil !== undefined) {
      if (retryUntil > Date.now() || method !== 'GET' || this.probing.has(route)) {
        return { allowed: false, releaseProbe: false };
      }
      this.probing.add(route);
      return { allowed: true, releaseProbe: true };
    }
    if (!this.verifiedRoutes.has(route)) {
      if (method !== 'GET' || this.probing.has(route)) {
        return { allowed: false, releaseProbe: false };
      }
      this.probing.add(route);
      return { allowed: true, releaseProbe: true };
    }
    return { allowed: true, releaseProbe: false };
  }

  public releaseProbe(route: string, epoch: number): void {
    if (epoch === this.getEpoch()) this.probing.delete(route);
  }

  public markHealthy(route: string, epoch: number, isProbe = false): void {
    if (epoch !== this.getEpoch()) return;
    if (this.retryAt.has(route) && !isProbe) return;
    this.retryAt.delete(route);
    this.verifiedRoutes.add(route);
  }

  public markCooldown(route: string, epoch: number): void {
    if (epoch !== this.getEpoch()) return;
    this.verifiedRoutes.delete(route);
    this.retryAt.set(route, Date.now() + this.retryMs);
  }

  public hasActiveProbe(baseUrl: string, getRoutes: () => readonly string[] | undefined): boolean {
    if (this.probing.size === 0) return false;
    const rawRoutes = getRoutes();
    if (!rawRoutes) return false;
    for (const raw of rawRoutes) {
      const route = tailnetOrigin(raw);
      if (route && route !== baseUrl && this.probing.has(route)) return true;
    }
    return false;
  }
}
