import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo, ReactNode } from 'react';
import { Vehicle, UserRole, NavigationTab, BayZone, VehicleTask } from '../types/vehicle';
import { safeStorage, isSupabaseConnected } from '../lib/supabase';
import { vehicleService } from '../services/vehicleService';
import { realtimeVehicleService } from '../services/realtimeVehicleService';
import { outboxService } from '../services/outboxService';
import { chimeService } from '../lib/chime';
import { hapticService } from '../lib/haptics';
import { useAuth } from './AuthContext';
import { deduplicateTasks } from '../utils/vehicleUtils';
import { getSriLankaTodayString } from '../utils/workshopHoursUtils';

export interface VehicleStateContextType {
  vehicles: Vehicle[];
  selectedVehicle: Vehicle | null;
  currentRole: UserRole;
  activeTab: NavigationTab;
  isLoading: boolean;
  isRealtimeConnected: boolean;
  outboxPendingCount: number;
  outboxFailedCount: number;
  isOutboxSyncing: boolean;
}

export interface VehicleInternalContextType {
  setVehicles: React.Dispatch<React.SetStateAction<Vehicle[]>>;
  setSelectedVehicle: (vehicle: Vehicle | null) => void;
  setCurrentRole: (role: UserRole) => void;
  setActiveTab: (tab: NavigationTab) => void;
  vehiclesRef: React.MutableRefObject<Vehicle[]>;
  activeTabRef: React.MutableRefObject<NavigationTab>;
  currentRoleRef: React.MutableRefObject<UserRole>;
  selectedVehicleStateRef: React.MutableRefObject<Vehicle | null>;
  locallyCreatedVehiclesRef: React.MutableRefObject<Set<string>>;
  isMountedRef: React.MutableRefObject<boolean>;
  debouncedRefetch: () => void;
  fetchSupabaseData: (isInitialLoad?: boolean) => Promise<void>;
}

export const VehicleStateContext = createContext<VehicleStateContextType | undefined>(undefined);
export const VehicleInternalContext = createContext<VehicleInternalContextType | undefined>(undefined);

const getVehicleCacheKey = (branchId?: string) => `um_cached_vehicles_${branchId || 'orugodawatta_sec5'}`;

const loadCachedVehicles = (branchId?: string): Vehicle[] => {
  try {
    const key = getVehicleCacheKey(branchId);
    let cached = safeStorage.getItem(key);
    // Backward-compatibility: migrate legacy un-scoped cache if branch is orugodawatta_sec5
    if (!cached && (!branchId || branchId === 'orugodawatta_sec5')) {
      cached = safeStorage.getItem('um_cached_vehicles');
    }
    if (cached) return JSON.parse(cached);
  } catch {
    /* ignore cache read error */
  }
  return [];
};

export const VehicleStateProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { activeBranchId, user, userProfile } = useAuth();
  const activeUserId = user?.id as string | undefined;
  const [currentRole, setCurrentRole] = useState<UserRole>('viewer');
  const [activeTab, setActiveTab] = useState<NavigationTab>('overview');

  const currentRoleRef = useRef<UserRole>(currentRole);
  const activeTabRef = useRef<NavigationTab>(activeTab);
  useEffect(() => {
    currentRoleRef.current = currentRole;
  }, [currentRole]);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // Reactive selection
  const [selectedVehicleState, setSelectedVehicleState] = useState<Vehicle | null>(null);
  const selectedVehicleStateRef = useRef<Vehicle | null>(null);
  useEffect(() => {
    selectedVehicleStateRef.current = selectedVehicleState;
  }, [selectedVehicleState]);

  // Vehicles Domain State with Branch-Scoped Offline Cache Hydration
  const [vehicles, setVehicles] = useState<Vehicle[]>(() => loadCachedVehicles(activeBranchId));

  // Re-hydrate from branch-specific cache whenever activeBranchId switches
  useEffect(() => {
    const branchVehicles = loadCachedVehicles(activeBranchId);
    setVehicles(branchVehicles);
  }, [activeBranchId]);

  const vehiclesRef = useRef<Vehicle[]>(vehicles);
  useEffect(() => {
    vehiclesRef.current = vehicles;
  }, [vehicles]);

  const selectedVehicle = useMemo(() => {
    if (!selectedVehicleState) return null;
    return vehicles.find(v => v.id === selectedVehicleState.id) || selectedVehicleState;
  }, [vehicles, selectedVehicleState]);

  const [isLoading, setIsLoading] = useState<boolean>(() => isSupabaseConnected);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState<boolean>(false);

  const isMountedRef = useRef<boolean>(true);
  const realtimeDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const locallyCreatedVehiclesRef = useRef<Set<string>>(new Set());
  const activeBranchRef = useRef<string>(activeBranchId);
  const fetchSeqRef = useRef<number>(0);

  useEffect(() => {
    activeBranchRef.current = activeBranchId;
    // Invalidate any in-flight fetches from the previous branch
    fetchSeqRef.current += 1;
  }, [activeBranchId]);

  useEffect(() => {
    isMountedRef.current = true;
    const safetyTimer = setTimeout(() => {
      if (isMountedRef.current) {
        setIsLoading(false);
      }
    }, 3000);
    return () => {
      isMountedRef.current = false;
      clearTimeout(safetyTimer);
      if (realtimeDebounceRef.current) clearTimeout(realtimeDebounceRef.current);
    };
  }, []);

  // 1. Live Data Fetch via Service Repository
  const fetchSupabaseData = useCallback(async (isInitialLoad = false) => {
    const branchAtStart = activeBranchId;
    const seq = ++fetchSeqRef.current;

    if (!isSupabaseConnected) {
      if (isMountedRef.current && activeBranchRef.current === branchAtStart) {
        setVehicles(prev => {
          const now = new Date();
          const slDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
          const startOfToday = new Date(`${slDateStr}T00:00:00+05:30`);
          const cleaned = prev
            .map(v => {
              const d = new Date(v.intake_at || v.created_at);
              if (!v.is_finished && !Number.isNaN(d.getTime()) && d < startOfToday) {
                if (v.current_zone === 'inspection') {
                  return {
                    ...v,
                    current_zone: 'completed' as BayZone,
                    is_finished: true,
                    status: 'finished',
                    completed_at: now.toISOString(),
                  };
                }
                return null;
              }
              return v;
            })
            .filter((v): v is Vehicle => v !== null);
          safeStorage.setItem(getVehicleCacheKey(branchAtStart), JSON.stringify(cleaned));
          return cleaned;
        });
      }
      if (isInitialLoad && isMountedRef.current) setIsLoading(false);
      return;
    }

    try {
      const formatted = await vehicleService.fetchLiveVehicles(branchAtStart);
      if (isMountedRef.current && seq === fetchSeqRef.current && activeBranchRef.current === branchAtStart) {
        setVehicles(formatted);
        safeStorage.setItem(getVehicleCacheKey(branchAtStart), JSON.stringify(formatted));
        setIsRealtimeConnected(true);
      }
    } catch (err) {
      console.warn('[VehicleStateContext] Supabase fetch fallback to local cache:', err);
      if (isMountedRef.current && seq === fetchSeqRef.current && activeBranchRef.current === branchAtStart) {
        setIsRealtimeConnected(false);
      }
    } finally {
      if (isInitialLoad && isMountedRef.current && seq === fetchSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [activeBranchId]);

  const debouncedRefetch = useCallback(() => {
    if (realtimeDebounceRef.current) clearTimeout(realtimeDebounceRef.current);
    realtimeDebounceRef.current = setTimeout(() => {
      fetchSupabaseData(false);
    }, 300);
  }, [fetchSupabaseData]);

  // Outbox subscription scoped to current user & branch
  const [outboxPendingCount, setOutboxPendingCount] = useState<number>(() =>
    activeUserId ? outboxService.getPendingCount({ branchId: activeBranchId, userId: activeUserId }) : 0
  );
  const [outboxFailedCount, setOutboxFailedCount] = useState<number>(() =>
    activeUserId ? outboxService.getFailedCount({ branchId: activeBranchId, userId: activeUserId }) : 0
  );
  const [isOutboxSyncing, setIsOutboxSyncing] = useState<boolean>(false);

  useEffect(() => {
    const scope = { branchId: activeBranchId, userId: activeUserId };
    const syncCounts = (syncing: boolean) => {
      setOutboxPendingCount(activeUserId ? outboxService.getPendingCount(scope) : 0);
      setOutboxFailedCount(activeUserId ? outboxService.getFailedCount(scope) : 0);
      setIsOutboxSyncing(syncing);
    };
    syncCounts(false);
    const unsubscribe = outboxService.subscribe((_count, syncing) => {
      syncCounts(syncing);
    });
    return unsubscribe;
  }, [activeBranchId, activeUserId]);

  // Realtime subscription outside the UI tree
  useEffect(() => {
    fetchSupabaseData(true);

    const unsubscribe = realtimeVehicleService.subscribeToBranch(activeBranchId, {
      onInsert: async newV => {
        if (!isMountedRef.current) return;
        const vehicleId = newV.id as string;
        const vehicleNo = typeof newV.vehicle_no === 'string' ? newV.vehicle_no.trim().toUpperCase() : '';

        if (locallyCreatedVehiclesRef.current.has(vehicleId) || (vehicleNo && locallyCreatedVehiclesRef.current.has(vehicleNo))) {
          return;
        }

        const targetZone = newV.current_zone as BayZone;
        const currentTab = activeTabRef.current;
        if (targetZone === currentTab || currentTab === 'overview') {
          try { chimeService.playArrivalChime(); } catch { /* ignore */ }
          try { hapticService.triggerArrivalHaptic(); } catch { /* ignore */ }
        }

        const fullVehicle = await vehicleService.fetchVehicleById(vehicleId);
        if (isMountedRef.current) {
          if (fullVehicle && (!fullVehicle.branch_id || fullVehicle.branch_id === activeBranchId)) {
            setVehicles(prev => {
              if (prev.some(v => v.id === fullVehicle.id)) {
                return prev.map(v => (v.id === fullVehicle.id ? fullVehicle : v));
              }
              return [fullVehicle, ...prev];
            });
          } else {
            debouncedRefetch();
          }
        }
      },
      onUpdate: updated => {
        if (!isMountedRef.current) return;
        const targetZone = updated.current_zone as BayZone;
        const currentTab = activeTabRef.current;

        const prevV = vehiclesRef.current.find(v => v.id === updated.id);
        if (prevV && prevV.current_zone !== targetZone && (targetZone === currentTab || currentTab === 'overview')) {
          try { chimeService.playArrivalChime(); } catch { /* ignore */ }
          try { hapticService.triggerArrivalHaptic(); } catch { /* ignore */ }
        }

        setVehicles(prev =>
          prev.map(v => {
            if (v.id !== updated.id) return v;
            return {
              ...v,
              vehicle_no: 'vehicle_no' in updated ? (updated.vehicle_no as string) : v.vehicle_no,
              branch_id: 'branch_id' in updated ? (updated.branch_id as string | undefined) : v.branch_id,
              current_zone: ('current_zone' in updated ? (updated.current_zone as BayZone) : v.current_zone),
              technician_name: 'technician_name' in updated ? (updated.technician_name as string | null) : v.technician_name,
              assigned_tech: 'assigned_tech' in updated ? ((updated.assigned_tech as string) || 'Unassigned') : v.assigned_tech,
              assigned_advisor: 'assigned_advisor' in updated ? (updated.assigned_advisor as string | null) : v.assigned_advisor,
              vehicle_type: 'vehicle_type' in updated ? (updated.vehicle_type as any) : v.vehicle_type,
              remarks: 'remarks' in updated ? ((updated.remarks as string) ?? '') : v.remarks,
              is_booking: 'is_booking' in updated ? Boolean(updated.is_booking) : v.is_booking,
              has_additional_repairs: 'has_additional_repairs' in updated ? Boolean(updated.has_additional_repairs) : v.has_additional_repairs,
              completed_at: 'completed_at' in updated ? (updated.completed_at as string | null) : v.completed_at,
              is_finished: 'is_finished' in updated ? Boolean(updated.is_finished) : v.is_finished,
              status: 'status' in updated ? ((updated.status as 'active' | 'finished' | 'incomplete' | 'on_hold') || v.status) : v.status,
              is_urgent: 'is_urgent' in updated ? Boolean(updated.is_urgent) : v.is_urgent,
              urgent_note: 'urgent_note' in updated ? (updated.urgent_note as string | null) : v.urgent_note,
              is_paused: 'is_paused' in updated ? Boolean(updated.is_paused) : v.is_paused,
              paused_at: 'paused_at' in updated ? (updated.paused_at as string | null) : v.paused_at,
              paused_seconds: 'paused_seconds' in updated ? (Number(updated.paused_seconds) || 0) : v.paused_seconds,
              pause_reason: 'pause_reason' in updated ? (updated.pause_reason as string | null) : v.pause_reason,
              effective_completed_at: 'effective_completed_at' in updated ? (updated.effective_completed_at as string | null) : v.effective_completed_at,
              gross_tat_seconds: 'gross_tat_seconds' in updated ? (Number(updated.gross_tat_seconds) || 0) : v.gross_tat_seconds,
              net_tat_seconds: 'net_tat_seconds' in updated ? (Number(updated.net_tat_seconds) || 0) : v.net_tat_seconds,
              total_break_seconds: 'total_break_seconds' in updated ? (Number(updated.total_break_seconds) || 0) : v.total_break_seconds,
            };
          })
        );
      },
      onDelete: deletedId => {
        if (!isMountedRef.current) return;
        setVehicles(prev => prev.filter(v => v.id !== deletedId));
        if (selectedVehicleStateRef.current?.id === deletedId) {
          setSelectedVehicleState(null);
        }
      },
      onTaskChange: (eventType, taskData) => {
        if (!isMountedRef.current) return;
        if (!vehiclesRef.current.some(v => v.id === taskData.vehicle_id)) return;

        setVehicles(prev =>
          prev.map(v => {
            if (v.id !== taskData.vehicle_id) return v;
            if (eventType === 'INSERT') {
              // Reconcile optimistic tasks (with temporary 'task-' ID or matching task_type)
              const existingIdx = v.tasks.findIndex(
                t => t.id === taskData.id || t.task_type === taskData.task_type
              );
              let newTasks: VehicleTask[];
              if (existingIdx !== -1) {
                newTasks = [...v.tasks];
                const existing = newTasks[existingIdx];
                newTasks[existingIdx] = {
                  ...existing,
                  ...taskData,
                  is_completed: typeof taskData.is_completed === 'boolean' ? taskData.is_completed : existing.is_completed,
                  completed_at: taskData.completed_at !== undefined ? taskData.completed_at : existing.completed_at,
                  completed_by: taskData.completed_by !== undefined ? taskData.completed_by : existing.completed_by,
                };
              } else {
                newTasks = [...v.tasks, taskData];
              }
              return { ...v, tasks: deduplicateTasks(newTasks) };
            }
            if (eventType === 'DELETE') {
              return { ...v, tasks: v.tasks.filter(t => t.id !== taskData.id) };
            }
            const updatedTasks = v.tasks.map(t => {
              if (t.id !== taskData.id && t.task_type !== taskData.task_type) return t;
              return {
                ...t,
                id: taskData.id || t.id,
                is_completed: typeof taskData.is_completed === 'boolean' ? taskData.is_completed : t.is_completed,
                completed_at: taskData.completed_at !== undefined ? taskData.completed_at : t.completed_at,
                completed_by: taskData.completed_by !== undefined ? taskData.completed_by : t.completed_by,
                is_required: typeof taskData.is_required === 'boolean' ? taskData.is_required : t.is_required,
                task_name: taskData.task_name || t.task_name,
                task_type: taskData.task_type || t.task_type,
              };
            });
            return { ...v, tasks: deduplicateTasks(updatedTasks) };
          })
        );
      },
      onStageLogChange: (eventType, logData) => {
        if (!isMountedRef.current) return;
        if (!vehiclesRef.current.some(v => v.id === logData.vehicle_id)) return;

        setVehicles(prev =>
          prev.map(v => {
            if (v.id !== logData.vehicle_id) return v;
            if (eventType === 'INSERT') {
              if (v.stage_logs.some(l => l.id === logData.id)) return v;
              const tempLogIndex = v.stage_logs.findIndex(
                l => l.id.startsWith('log-') && l.to_zone === logData.to_zone && !l.exited_at
              );
              if (tempLogIndex !== -1) {
                const reconciledLogs = [...v.stage_logs];
                reconciledLogs[tempLogIndex] = logData;
                return { ...v, stage_logs: reconciledLogs };
              }
              if (v.stage_logs.some(l => l.to_zone === logData.to_zone && l.entered_at === logData.entered_at)) {
                return v;
              }
              return { ...v, stage_logs: [...v.stage_logs, logData] };
            }
            if (eventType === 'DELETE') {
              return { ...v, stage_logs: v.stage_logs.filter(l => l.id !== logData.id) };
            }
            const updatedLogs = v.stage_logs.map(l => {
              if (l.id !== logData.id) return l;
              return {
                ...l,
                work_started_at: logData.work_started_at !== undefined ? logData.work_started_at : l.work_started_at,
                work_completed_at: logData.work_completed_at !== undefined ? logData.work_completed_at : l.work_completed_at,
                idle_seconds: typeof logData.idle_seconds === 'number' ? logData.idle_seconds : l.idle_seconds,
                active_seconds: typeof logData.active_seconds === 'number' ? logData.active_seconds : l.active_seconds,
                break_seconds: typeof logData.break_seconds === 'number' ? logData.break_seconds : l.break_seconds,
                exited_at: logData.exited_at !== undefined ? logData.exited_at : l.exited_at,
                duration_seconds: typeof logData.duration_seconds === 'number' ? logData.duration_seconds : l.duration_seconds,
                is_paused: logData.is_paused !== undefined ? Boolean(logData.is_paused) : l.is_paused,
                paused_at: logData.paused_at !== undefined ? logData.paused_at : l.paused_at,
                paused_seconds: typeof logData.paused_seconds === 'number' ? logData.paused_seconds : l.paused_seconds,
                is_dispatched: logData.is_dispatched !== undefined ? Boolean(logData.is_dispatched) : l.is_dispatched,
                to_zone: logData.to_zone || l.to_zone,
                from_zone: logData.from_zone !== undefined ? logData.from_zone : l.from_zone,
              };
            });
            return { ...v, stage_logs: updatedLogs };
          })
        );
      },
      onStatusChange: isConnected => {
        if (isMountedRef.current) setIsRealtimeConnected(isConnected);
      },
    });

    return unsubscribe;
  }, [fetchSupabaseData, debouncedRefetch, activeBranchId]);

  // Midnight Rollover & Day Boundary Reconciliation (Asia/Colombo UTC+05:30)
  useEffect(() => {
    let timer: NodeJS.Timeout;
    const lastCheckedDateRef = { current: getSriLankaTodayString() };
    const lastHiddenAtRef = { current: Date.now() };

    const runDayReconciliationAndRefresh = async () => {
      try {
        await vehicleService.reconcileDailyVehicles(activeBranchId);
      } catch (err) {
        console.warn('[VehicleStateContext] Day reconciliation error:', err);
      }
      fetchSupabaseData(false);
    };

    const scheduleMidnightRefresh = () => {
      const now = new Date();
      const slDateStr = getSriLankaTodayString(now);
      const todayMidnight = new Date(`${slDateStr}T00:00:05+05:30`);
      const nextMidnight = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000);
      const msUntilMidnight = Math.max(1000, nextMidnight.getTime() - now.getTime());

      timer = setTimeout(async () => {
        lastCheckedDateRef.current = getSriLankaTodayString();
        await runDayReconciliationAndRefresh();
        scheduleMidnightRefresh();
      }, msUntilMidnight);
    };

    scheduleMidnightRefresh();

    const handleVisibilityDayCheck = () => {
      if (typeof document === 'undefined') return;

      if (document.visibilityState === 'hidden') {
        lastHiddenAtRef.current = Date.now();
        return;
      }

      if (document.visibilityState === 'visible') {
        const currentDate = getSriLankaTodayString();
        const isDayRollover = currentDate !== lastCheckedDateRef.current;
        const hiddenDurationMs = Date.now() - lastHiddenAtRef.current;

        if (isDayRollover) {
          // Calendar date rolled over while device was asleep / tab backgrounded overnight
          lastCheckedDateRef.current = currentDate;
          runDayReconciliationAndRefresh();
        } else if (hiddenDurationMs > 10 * 60 * 1000) {
          // Backgrounded for more than 10 minutes: refresh live vehicles without reconciliation
          fetchSupabaseData(false);
        }
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityDayCheck);
    }

    return () => {
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityDayCheck);
      }
    };
  }, [fetchSupabaseData, activeBranchId]);

  // Keep branch-scoped offline cache synchronized with optimistic/outbox mutations
  useEffect(() => {
    if (!isLoading && activeBranchId && activeBranchRef.current === activeBranchId) {
      try {
        safeStorage.setItem(getVehicleCacheKey(activeBranchId), JSON.stringify(vehicles));
      } catch { /* ignore storage quota errors */ }
    }
  }, [vehicles, activeBranchId, isLoading]);

  // Reconcile stale overnight vehicles on cold morning start when Super Admin opens app
  useEffect(() => {
    if (isSupabaseConnected && userProfile?.role === 'super_admin' && activeBranchId) {
      vehicleService
        .reconcileDailyVehicles(activeBranchId)
        .then(res => {
          if (res.completedCount > 0 || res.deletedCount > 0) {
            fetchSupabaseData(false);
          }
        })
        .catch(() => { /* ignore cold-start reconciliation errors */ });
    }
  }, [userProfile?.role, activeBranchId, fetchSupabaseData]);

  const stateValue = useMemo<VehicleStateContextType>(
    () => ({
      vehicles,
      selectedVehicle,
      currentRole,
      activeTab,
      isLoading,
      isRealtimeConnected,
      outboxPendingCount,
      outboxFailedCount,
      isOutboxSyncing,
    }),
    [
      vehicles,
      selectedVehicle,
      currentRole,
      activeTab,
      isLoading,
      isRealtimeConnected,
      outboxPendingCount,
      outboxFailedCount,
      isOutboxSyncing,
    ]
  );

  const internalValue = useMemo<VehicleInternalContextType>(
    () => ({
      setVehicles,
      setSelectedVehicle: setSelectedVehicleState,
      setCurrentRole,
      setActiveTab,
      vehiclesRef,
      activeTabRef,
      currentRoleRef,
      selectedVehicleStateRef,
      locallyCreatedVehiclesRef,
      isMountedRef,
      debouncedRefetch,
      fetchSupabaseData,
    }),
    [debouncedRefetch, fetchSupabaseData]
  );

  return (
    <VehicleStateContext.Provider value={stateValue}>
      <VehicleInternalContext.Provider value={internalValue}>
        {children}
      </VehicleInternalContext.Provider>
    </VehicleStateContext.Provider>
  );
};

export const useVehicleState = (): VehicleStateContextType => {
  const ctx = useContext(VehicleStateContext);
  if (!ctx) {
    throw new Error('useVehicleState must be used within a VehicleStateProvider');
  }
  return ctx;
};
