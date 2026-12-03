import { safeStorage } from '../lib/supabase';
import { vehicleService } from './vehicleService';
import { TaskType } from '../types/vehicle';

export type OutboxMutationType =
  | 'START_STAGE_WORK'
  | 'TOGGLE_TASK'
  | 'TRANSFER_ZONE'
  | 'TRANSFER_TO_REPAIRS'
  | 'UPDATE_PLATE'
  | 'UPDATE_JOB_ORDER'
  | 'FINISH_JOB';

export interface OutboxMutation {
  id: string;
  type: OutboxMutationType;
  payload: any;
  branchId: string;
  userId?: string;
  createdAt: string;
  retryCount: number;
  nextRetryAt?: number;
  status: 'pending' | 'syncing' | 'failed';
}

export interface OutboxScopeFilter {
  branchId?: string;
  userId?: string;
}

const isTransientNetworkError = (err: unknown): boolean => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; code?: string; message?: string; isNonRetryable?: boolean };
  if (e.isNonRetryable) return false;
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) return false;
  if (typeof e.code === 'string' && /^(42|23|22|PGRST)/.test(e.code)) return false;
  const msg = (e.message || String(err)).toLowerCase();
  return (
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timeout') ||
    msg.includes('abort') ||
    msg.includes('connection')
  );
};

type OutboxListener = (pendingCount: number, isSyncing: boolean, failedCount: number) => void;

class OutboxService {
  private static readonly STORAGE_KEY = 'um_offline_outbox';
  private static readonly MAX_RETRIES = 8;
  private static readonly BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];

  private queue: OutboxMutation[] = [];
  private listeners = new Set<OutboxListener>();
  private isDraining = false;

  constructor() {
    this.hydrateFromStorage();
  }

  private hydrateFromStorage() {
    try {
      const raw = safeStorage.getItem(OutboxService.STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          // Reset any items that were stuck in 'syncing' back to 'pending' on app boot
          this.queue = parsed.map(item => ({
            ...item,
            status: item.status === 'syncing' ? 'pending' : item.status,
          }));
        }
      }
    } catch {
      this.queue = [];
    }
  }

  private persist() {
    try {
      safeStorage.setItem(OutboxService.STORAGE_KEY, JSON.stringify(this.queue));
    } catch {
      /* ignore storage quota errors */
    }
    this.notify();
  }

  private notify() {
    const pendingCount = this.getPendingCount();
    const failedCount = this.getFailedCount();
    this.listeners.forEach(listener => {
      try {
        listener(pendingCount, this.isDraining, failedCount);
      } catch {
        /* ignore callback errors */
      }
    });
  }

  public subscribe(listener: OutboxListener): () => void {
    this.listeners.add(listener);
    listener(this.getPendingCount(), this.isDraining, this.getFailedCount());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private matchesScope(mutation: OutboxMutation, filter?: OutboxScopeFilter): boolean {
    if (!filter) return true;
    if (filter.branchId && mutation.branchId !== filter.branchId) return false;
    if (filter.userId && mutation.userId !== filter.userId) return false;
    return true;
  }

  public getPendingCount(filter?: OutboxScopeFilter): number {
    return this.queue.filter(
      m => (m.status === 'pending' || m.status === 'syncing') && this.matchesScope(m, filter)
    ).length;
  }

  public getFailedCount(filter?: OutboxScopeFilter): number {
    return this.queue.filter(m => m.status === 'failed' && this.matchesScope(m, filter)).length;
  }

  public getQueue(): readonly OutboxMutation[] {
    return this.queue;
  }

  /**
   * Enqueue a new mutation into the persistent offline outbox
   */
  public enqueue(
    type: OutboxMutationType,
    payload: any,
    branchId: string,
    userId?: string
  ): OutboxMutation {
    const mutation: OutboxMutation = {
      id: `outbox-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      payload,
      branchId,
      userId,
      createdAt: new Date().toISOString(),
      retryCount: 0,
      status: 'pending',
    };

    // Deduplication / Coalescing for frequent single-property updates:
    // Remove superseded pending entry and append at the tail to preserve FIFO causality
    if (type === 'TOGGLE_TASK') {
      const existingIdx = this.queue.findIndex(
        m =>
          m.type === 'TOGGLE_TASK' &&
          m.status === 'pending' &&
          m.branchId === branchId &&
          (!userId || m.userId === userId) &&
          (m.payload.taskId === payload.taskId ||
            (payload.fallback &&
              m.payload.fallback?.vehicleId === payload.fallback.vehicleId &&
              m.payload.fallback?.taskType === payload.fallback.taskType))
      );
      if (existingIdx !== -1) {
        this.queue.splice(existingIdx, 1);
      }
    } else if (type === 'UPDATE_PLATE') {
      const existingIdx = this.queue.findIndex(
        m =>
          m.type === 'UPDATE_PLATE' &&
          m.payload.vehicleId === payload.vehicleId &&
          m.status === 'pending' &&
          m.branchId === branchId &&
          (!userId || m.userId === userId)
      );
      if (existingIdx !== -1) {
        this.queue.splice(existingIdx, 1);
      }
    }

    this.queue.push(mutation);
    this.persist();
    return mutation;
  }

  /**
   * Drain the queue in FIFO order, executing against vehicleService.
   * Scoped optionally by userId/branchId; permanent non-network errors are marked failed
   * without blocking unrelated pending items behind them.
   */
  public async drainQueue(
    filter?: OutboxScopeFilter,
    options?: { respectBackoff?: boolean }
  ): Promise<{ successCount: number; failureCount: number }> {
    if (this.isDraining) return { successCount: 0, failureCount: 0 };
    if (this.getPendingCount(filter) === 0) return { successCount: 0, failureCount: 0 };

    const pendingItems = this.queue.filter(m => m.status === 'pending' && this.matchesScope(m, filter));
    if (options?.respectBackoff && pendingItems.length > 0 && pendingItems[0].nextRetryAt && Date.now() < pendingItems[0].nextRetryAt) {
      return { successCount: 0, failureCount: 0 };
    }

    this.isDraining = true;
    this.notify();

    let successCount = 0;
    let failureCount = 0;

    try {
      for (const mutation of pendingItems) {
        if (options?.respectBackoff && mutation.nextRetryAt && Date.now() < mutation.nextRetryAt) {
          break;
        }
        mutation.status = 'syncing';
        this.persist();

        try {
          await this.executeMutation(mutation);
          this.queue = this.queue.filter(m => m.id !== mutation.id);
          successCount++;
          this.persist();
        } catch (err) {
          console.warn(`[outboxService] Failed to replay mutation ${mutation.id}:`, err);
          if (!isTransientNetworkError(err)) {
            // Permanent client/authorization/constraint error: quarantine this item and continue others
            mutation.retryCount = OutboxService.MAX_RETRIES;
            mutation.nextRetryAt = undefined;
            mutation.status = 'failed';
            failureCount++;
            this.persist();
            continue;
          }

          mutation.retryCount++;
          const backoffIdx = Math.min(mutation.retryCount - 1, OutboxService.BACKOFF_MS.length - 1);
          mutation.nextRetryAt = Date.now() + OutboxService.BACKOFF_MS[backoffIdx];
          mutation.status = mutation.retryCount >= OutboxService.MAX_RETRIES ? 'failed' : 'pending';
          failureCount++;
          this.persist();
          // Transient offline failure: pause FIFO replay until network recovers
          break;
        }
      }
    } finally {
      this.isDraining = false;
      this.notify();
    }

    return { successCount, failureCount };
  }

  private async executeMutation(mutation: OutboxMutation): Promise<void> {
    const { type, payload, createdAt } = mutation;
    const eventTime = createdAt || new Date().toISOString();

    switch (type) {
      case 'START_STAGE_WORK':
        await vehicleService.startWork(payload.vehicleId, payload.startedBy, eventTime, null, null);
        break;

      case 'TOGGLE_TASK':
        await vehicleService.toggleTask(
          payload.taskId,
          payload.nextCompleted,
          payload.completedBy,
          payload.fallback as { vehicleId: string; taskType: TaskType } | undefined,
          payload.occurredAt || eventTime
        );
        break;

      case 'TRANSFER_ZONE':
        await vehicleService.transferZone(
          payload.vehicleId,
          payload.toZone,
          payload.toZone,
          undefined,
          eventTime,
          null,
          null,
          null,
          undefined,
          payload.movedBy
        );
        break;

      case 'TRANSFER_TO_REPAIRS':
        await vehicleService.transferToRepairs(payload.vehicleId, payload.isRepairs, payload.reason);
        break;

      case 'UPDATE_PLATE':
        await vehicleService.updateVehiclePlate(payload.vehicleId, payload.newPlate);
        break;

      case 'UPDATE_JOB_ORDER':
        await vehicleService.updateJobOrder(
          payload.vehicleId,
          payload.currentTasks,
          payload.finalTaskTypes,
          payload.updatedRemarks,
          payload.urgencyData,
          payload.metadata
        );
        break;

      case 'FINISH_JOB':
        await vehicleService.finishJob(
          payload.vehicleId,
          payload.advisorName,
          eventTime,
          null,
          null,
          null
        );
        break;

      default:
        console.warn('[outboxService] Unknown mutation type:', type);
    }
  }

  /**
   * Re-queues failed mutations back to 'pending' and drains immediately.
   */
  public async retryFailed(filter?: OutboxScopeFilter): Promise<{ successCount: number; failureCount: number }> {
    let changed = false;
    this.queue = this.queue.map(m => {
      if (m.status === 'failed' && this.matchesScope(m, filter)) {
        changed = true;
        return { ...m, status: 'pending', retryCount: 0, nextRetryAt: undefined };
      }
      return m;
    });
    if (changed) {
      this.persist();
    }
    return this.drainQueue(filter);
  }

  /**
   * Discards permanently failed mutations while preserving pending ones.
   */
  public discardFailed(filter?: OutboxScopeFilter) {
    this.queue = this.queue.filter(m => !(m.status === 'failed' && this.matchesScope(m, filter)));
    this.persist();
  }

  /**
   * Clears all failed or pending mutations (useful for troubleshooting/resets)
   */
  public clearQueue() {
    this.queue = [];
    this.persist();
  }
}

export const outboxService = new OutboxService();
