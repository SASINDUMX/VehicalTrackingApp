import { beforeEach, describe, expect, it, vi } from 'vitest';
import { outboxService } from '../services/outboxService';

const { storage, startWorkMock, toggleTaskMock, transferZoneMock, finishJobMock } = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  startWorkMock: vi.fn(),
  toggleTaskMock: vi.fn(),
  transferZoneMock: vi.fn(),
  finishJobMock: vi.fn(),
}));

vi.mock('../lib/supabase', () => ({
  isSupabaseConnected: true,
  supabase: null,
  safeStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, val: string) => {
      storage.set(key, val);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
}));

vi.mock('../services/vehicleService', () => ({
  vehicleService: {
    startWork: (...args: unknown[]) => startWorkMock(...args),
    toggleTask: (...args: unknown[]) => toggleTaskMock(...args),
    transferZone: (...args: unknown[]) => transferZoneMock(...args),
    transferToRepairs: vi.fn(),
    updateVehiclePlate: vi.fn(),
    updateJobOrder: vi.fn(),
    finishJob: (...args: unknown[]) => finishJobMock(...args),
  },
}));

describe('outboxService', () => {
  beforeEach(() => {
    storage.clear();
    outboxService.clearQueue();
    startWorkMock.mockReset();
    toggleTaskMock.mockReset();
    transferZoneMock.mockReset();
    finishJobMock.mockReset();
  });

  it('isolates pending/failed counts and draining by userId and branchId', async () => {
    outboxService.enqueue('START_STAGE_WORK', { vehicleId: 'v1', startedBy: 'Tech A' }, 'sec5', 'user-a');
    outboxService.enqueue('START_STAGE_WORK', { vehicleId: 'v2', startedBy: 'Tech B' }, 'sec2', 'user-b');

    expect(outboxService.getPendingCount({ branchId: 'sec5', userId: 'user-a' })).toBe(1);
    expect(outboxService.getPendingCount({ branchId: 'sec2', userId: 'user-b' })).toBe(1);

    startWorkMock.mockResolvedValue(undefined);
    const res = await outboxService.drainQueue({ branchId: 'sec5', userId: 'user-a' });
    expect(res).toEqual({ successCount: 1, failureCount: 0 });
    expect(outboxService.getPendingCount({ branchId: 'sec5', userId: 'user-a' })).toBe(0);
    expect(outboxService.getPendingCount({ branchId: 'sec2', userId: 'user-b' })).toBe(1);
  });

  it('quarantines permanent 4xx/permission failures without blocking healthy queued mutations', async () => {
    outboxService.enqueue('START_STAGE_WORK', { vehicleId: 'v-bad', startedBy: 'Tech' }, 'sec5', 'user-a');
    outboxService.enqueue('TOGGLE_TASK', { taskId: 't1', nextCompleted: true }, 'sec5', 'user-a');

    startWorkMock.mockRejectedValueOnce({ status: 403, code: '42501', message: 'Forbidden' });
    toggleTaskMock.mockResolvedValueOnce(undefined);

    const res = await outboxService.drainQueue({ branchId: 'sec5', userId: 'user-a' });
    expect(res).toEqual({ successCount: 1, failureCount: 1 });
    expect(outboxService.getFailedCount({ branchId: 'sec5', userId: 'user-a' })).toBe(1);
    expect(outboxService.getPendingCount({ branchId: 'sec5', userId: 'user-a' })).toBe(0);

    outboxService.discardFailed({ branchId: 'sec5', userId: 'user-a' });
    expect(outboxService.getFailedCount({ branchId: 'sec5', userId: 'user-a' })).toBe(0);
  });

  it('coalesces repeated TOGGLE_TASK updates for the same task and user', () => {
    outboxService.enqueue('TOGGLE_TASK', { taskId: 't1', nextCompleted: true }, 'sec5', 'user-a');
    outboxService.enqueue('TOGGLE_TASK', { taskId: 't1', nextCompleted: false }, 'sec5', 'user-a');

    expect(outboxService.getPendingCount({ branchId: 'sec5', userId: 'user-a' })).toBe(1);
    expect(outboxService.getQueue()[0].payload.nextCompleted).toBe(false);
  });

  it('forwards offline enqueue createdAt timestamps and pauses/recovers on transient network failure', async () => {
    const startItem = outboxService.enqueue('START_STAGE_WORK', { vehicleId: 'v1', startedBy: 'Tech A' }, 'sec2', 'user-1');
    const transferItem = outboxService.enqueue('TRANSFER_ZONE', { vehicleId: 'v1', toZone: 'inspection', movedBy: 'Tech A' }, 'sec2', 'user-1');
    const finishItem = outboxService.enqueue('FINISH_JOB', { vehicleId: 'v1', advisorName: 'Advisor 1' }, 'sec2', 'user-1');

    startWorkMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const failedPass = await outboxService.drainQueue({ branchId: 'sec2', userId: 'user-1' });
    expect(failedPass).toEqual({ successCount: 0, failureCount: 1 });
    expect(outboxService.getPendingCount({ branchId: 'sec2', userId: 'user-1' })).toBe(3);

    startWorkMock.mockResolvedValueOnce(undefined);
    transferZoneMock.mockResolvedValueOnce(undefined);
    finishJobMock.mockResolvedValueOnce(undefined);

    const recoveredPass = await outboxService.drainQueue({ branchId: 'sec2', userId: 'user-1' });
    expect(recoveredPass).toEqual({ successCount: 3, failureCount: 0 });
    expect(outboxService.getPendingCount({ branchId: 'sec2', userId: 'user-1' })).toBe(0);

    expect(startWorkMock).toHaveBeenLastCalledWith('v1', 'Tech A', startItem.createdAt, null, null);
    expect(transferZoneMock).toHaveBeenCalledWith(
      'v1', 'inspection', 'inspection', undefined, transferItem.createdAt, null, null, null, undefined, 'Tech A'
    );
    expect(finishJobMock).toHaveBeenCalledWith('v1', 'Advisor 1', finishItem.createdAt, null, null, null);
  });

  it('appends coalesced TOGGLE_TASK to tail to preserve causality after TRANSFER_ZONE', () => {
    outboxService.enqueue('TOGGLE_TASK', { taskId: 't1', nextCompleted: true }, 'sec5', 'user-a');
    outboxService.enqueue('TRANSFER_ZONE', { vehicleId: 'v1', toZone: 'alignment', movedBy: 'Tech' }, 'sec5', 'user-a');
    outboxService.enqueue('TOGGLE_TASK', { taskId: 't1', nextCompleted: false }, 'sec5', 'user-a');

    const queue = outboxService.getQueue();
    expect(queue.map(m => m.type)).toEqual(['TRANSFER_ZONE', 'TOGGLE_TASK']);
    expect(queue[1].payload.nextCompleted).toBe(false);
  });

  it('respects exponential backoff when respectBackoff=true and forwards occurredAt on TOGGLE_TASK', async () => {
    const toggleItem = outboxService.enqueue(
      'TOGGLE_TASK',
      { taskId: 't1', nextCompleted: true, completedBy: 'Foreman 1' },
      'sec5',
      'user-a'
    );

    toggleTaskMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const first = await outboxService.drainQueue({ branchId: 'sec5', userId: 'user-a' });
    expect(first).toEqual({ successCount: 0, failureCount: 1 });

    // Background poll with respectBackoff=true skips immediately until backoff expires
    const skipped = await outboxService.drainQueue({ branchId: 'sec5', userId: 'user-a' }, { respectBackoff: true });
    expect(skipped).toEqual({ successCount: 0, failureCount: 0 });
    expect(toggleTaskMock).toHaveBeenCalledTimes(1);

    // Explicit reconnect (respectBackoff=false) drains immediately and passes occurredAt
    toggleTaskMock.mockResolvedValueOnce(undefined);
    const synced = await outboxService.drainQueue({ branchId: 'sec5', userId: 'user-a' });
    expect(synced).toEqual({ successCount: 1, failureCount: 0 });
    expect(toggleTaskMock).toHaveBeenLastCalledWith('t1', true, 'Foreman 1', undefined, toggleItem.createdAt);
  });
});
