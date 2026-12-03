import { Vehicle, VehicleTask, BayZone, TaskType, WorkshopMode } from "../types/vehicle";
import { getNetWorkingSeconds, getBreakOverlap, getCurrentActiveBreak } from "./workshopHoursUtils";
import { matchesVehicleSearch } from "./searchUtils";
import { APP_TERMINOLOGY } from "../constants/terminology";

const STATION_PLACEHOLDER_NAMES = new Set<string>([
  'unassigned',
  'workshop',
  ...Object.values(APP_TERMINOLOGY.stations).map(s => s.name.toLowerCase()),
]);

/**
 * Resolves the actual assigned mechanic name, ignoring default bay/station placeholders
 * (e.g. 'Unassigned', 'Workshop', 'Workshop Bay', 'Hoist Bay').
 */
export const getEffectiveTechnicianName = (vehicle: {
  technician_name?: string | null;
  assigned_tech?: string | null;
}): string | null => {
  const explicit = vehicle.technician_name?.trim();
  if (explicit) return explicit;
  const fallback = vehicle.assigned_tech?.trim();
  if (!fallback || STATION_PLACEHOLDER_NAMES.has(fallback.toLowerCase())) {
    return null;
  }
  return fallback;
};

export interface ProgressResult {
  completedCount: number;
  totalRequired: number;
  percent: number;
}

export const calculateJobSheetProgress = (tasks: VehicleTask[] = []): ProgressResult => {
  const completedCount = tasks.filter(t => t.is_completed).length;
  const totalRequired = tasks.filter(t => t.is_required).length;
  const percent = totalRequired ? Math.round((completedCount / totalRequired) * 100) : 0;

  return { completedCount, totalRequired, percent };
};

/**
 * Deduplicates vehicle tasks by task_type, prioritizing authoritative DB records (with UUIDs)
 * over temporary optimistic records (with 'task-' prefix), and preserving completion state.
 */
export const deduplicateTasks = (tasks: VehicleTask[] = []): VehicleTask[] => {
  const map = new Map<string, VehicleTask>();
  for (const t of tasks) {
    if (!t || !t.task_type) continue;
    const existing = map.get(t.task_type);
    if (!existing) {
      map.set(t.task_type, t);
    } else {
      const isExistingOptimistic = Boolean(existing.id && existing.id.startsWith('task-'));
      const isNewOptimistic = Boolean(t.id && t.id.startsWith('task-'));
      if (isExistingOptimistic && !isNewOptimistic) {
        map.set(t.task_type, {
          ...t,
          is_completed: existing.is_completed || t.is_completed,
          completed_at: t.completed_at || existing.completed_at,
          completed_by: t.completed_by || existing.completed_by,
        });
      } else {
        map.set(t.task_type, {
          ...existing,
          ...t,
          is_completed: existing.is_completed || t.is_completed,
          completed_at: existing.completed_at || t.completed_at,
          completed_by: existing.completed_by || t.completed_by,
        });
      }
    }
  }
  return Array.from(map.values());
};

export const getTaskTypeForBay = (zone: BayZone): TaskType => {
  switch (zone) {
    case "workshop": return "general_service";
    case "hoist": return "hoist_service";
    case "alignment": return "wheel_alignment";
    default: return "general_service";
  }
};

export const getBayForTaskType = (taskType: TaskType): BayZone => {
  switch (taskType) {
    case "general_service": return "workshop";
    case "hoist_service": return "hoist";
    case "wheel_alignment": return "alignment";
    default: return "workshop";
  }
};

export const getVehicleEffectiveEndDate = (vehicle: Vehicle): Date => {
  if (vehicle.effective_completed_at) {
    const d = new Date(vehicle.effective_completed_at);
    if (!Number.isNaN(d.getTime())) return d;
  }

  // Dispatched to Advisor Inspection Zone marks the definitive end of all vehicle time calculations
  // Use the latest inspection entry in case the vehicle was returned to a bay for rework
  for (let i = vehicle.stage_logs.length - 1; i >= 0; i--) {
    const log = vehicle.stage_logs[i];
    if (log.to_zone === 'inspection' && log.entered_at) {
      const d = new Date(log.entered_at);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }

  if (vehicle.completed_at) {
    const d = new Date(vehicle.completed_at);
    if (!Number.isNaN(d.getTime())) return d;
  }

  return new Date();
};

export const calculateTotalGrossIntakeSec = (vehicle: Vehicle): number => {
  if (!vehicle || !vehicle.intake_at) return 0;
  const start = new Date(vehicle.intake_at).getTime();
  if (Number.isNaN(start)) return 0;

  const end = getVehicleEffectiveEndDate(vehicle).getTime();
  return Math.max(0, Math.floor((end - start) / 1000));
};

export const calculateTotalNetWorkingSec = (vehicle: Vehicle): number => {
  if (!vehicle || !vehicle.intake_at) return 0;
  const end = getVehicleEffectiveEndDate(vehicle);
  return getNetWorkingSeconds(vehicle.intake_at, end);
};

export const formatDurationString = (
  totalSec: number,
  showSeconds: boolean = false,
  compact: boolean = true
): string => {
  if (Number.isNaN(totalSec) || totalSec <= 0) return showSeconds ? '0m 00s' : '0m';

  const MONTH_SEC = 30 * 86400; // 2,592,000s
  const WEEK_SEC = 7 * 86400;    // 604,800s
  const DAY_SEC = 86400;
  const HOUR_SEC = 3600;
  const MIN_SEC = 60;

  const mo = Math.floor(totalSec / MONTH_SEC);
  let rem = totalSec % MONTH_SEC;
  const w = Math.floor(rem / WEEK_SEC);
  rem = rem % WEEK_SEC;
  const d = Math.floor(rem / DAY_SEC);
  rem = rem % DAY_SEC;
  const h = Math.floor(rem / HOUR_SEC);
  rem = rem % HOUR_SEC;
  const m = Math.floor(rem / MIN_SEC);
  const s = rem % MIN_SEC;

  const parts: { val: number; unit: string }[] = [];
  if (mo > 0) parts.push({ val: mo, unit: 'mo' });
  if (w > 0) parts.push({ val: w, unit: 'w' });
  if (d > 0) parts.push({ val: d, unit: 'd' });
  if (h > 0) parts.push({ val: h, unit: 'h' });
  if (m > 0) parts.push({ val: m, unit: 'm' });

  // When live seconds are requested (active bay cards & stage timers):
  if (showSeconds) {
    // Multi-day repair stays: Top 2 units are sufficient and cleaner
    if (mo > 0 || w > 0 || d > 0) {
      if (parts.length >= 2) {
        return `${parts[0].val}${parts[0].unit} ${parts[1].val}${parts[1].unit}`;
      }
      return `${parts[0].val}${parts[0].unit}`;
    }
    // Intraday (under 24h): Precise ticking monospace format
    const padS = s < 10 ? `0${s}` : `${s}`;
    if (h > 0) {
      const padM = m < 10 ? `0${m}` : `${m}`;
      return `${h}h ${padM}m ${padS}s`;
    }
    return `${m}m ${padS}s`;
  }

  // Compact display without seconds: Top 2 significant non-zero units (cards, badges, overview)
  if (compact) {
    if (parts.length >= 2) {
      return `${parts[0].val}${parts[0].unit} ${parts[1].val}${parts[1].unit}`;
    }
    if (parts.length === 1) {
      return `${parts[0].val}${parts[0].unit}`;
    }
    return '0m';
  }

  // Full detailed display (for modal overview and audit timeline)
  if (parts.length === 0) {
    return '0m';
  }
  return parts.map(p => `${p.val}${p.unit}`).join(' ');
};

export const formatTotalTATString = (vehicle: Vehicle): string => {
  const netSec = calculateTotalNetWorkingSec(vehicle);
  return formatDurationString(netSec, false);
};

export interface VehicleModalTimers {
  totalElapsedStr: string;
  grossElapsedStr: string;
  activeStageDuration: string;
  activeStageDurationRaw: string;
}

export interface ActiveStageMetrics {
  state: 'finished' | 'inspection' | 'waiting' | 'idle' | 'queue_out' | 'active' | 'none';
  seconds: number;
  isPaused: boolean;
  isActiveBreak: boolean;
}

/**
 * Resolves current active bay timer state cleanly across Pass 1/Pass 2 rework and pause holds.
 * Prefers per-visit stage_logs.work_completed_at and rejects stale task completions predating entry.
 */
export const resolveActiveStageMetrics = (
  vehicle: Vehicle,
  now: Date = new Date()
): ActiveStageMetrics => {
  if (vehicle.is_finished) {
    return { state: 'finished', seconds: 0, isPaused: false, isActiveBreak: false };
  }
  if (vehicle.current_zone === 'inspection') {
    return { state: 'inspection', seconds: 0, isPaused: false, isActiveBreak: false };
  }

  const lastLog = vehicle.stage_logs[vehicle.stage_logs.length - 1];
  const isPaused = Boolean(vehicle.is_paused || lastLog?.is_paused);
  const pausedAtIso = vehicle.paused_at || lastLog?.paused_at || null;
  const pausedAtMs = pausedAtIso ? new Date(pausedAtIso).getTime() : Number.NaN;
  const evalMs =
    isPaused && !Number.isNaN(pausedAtMs) ? Math.min(now.getTime(), pausedAtMs) : now.getTime();
  const effectiveNow = new Date(evalMs);
  const isActiveBreak = !isPaused && Boolean(getCurrentActiveBreak(effectiveNow));

  if (vehicle.current_zone === 'waiting') {
    const enterMs = lastLog?.entered_at
      ? new Date(lastLog.entered_at).getTime()
      : new Date(vehicle.intake_at).getTime();
    const waitSec = Number.isNaN(enterMs) ? 0 : Math.max(0, Math.floor((evalMs - enterMs) / 1000));
    return { state: 'waiting', seconds: waitSec, isPaused, isActiveBreak };
  }

  if (!lastLog || lastLog.exited_at) {
    return { state: 'none', seconds: 0, isPaused, isActiveBreak };
  }

  const enterMs = new Date(lastLog.entered_at).getTime();
  if (!lastLog.work_started_at) {
    const idleSec = Number.isNaN(enterMs) ? 0 : Math.max(0, Math.floor((evalMs - enterMs) / 1000));
    return { state: 'idle', seconds: idleSec, isPaused, isActiveBreak };
  }

  const workStartMs = new Date(lastLog.work_started_at).getTime();
  const bayTaskType = getTaskTypeForBay(vehicle.current_zone);
  const currentTask =
    vehicle.tasks.find(t => t.task_type === bayTaskType && t.is_required) ||
    vehicle.tasks.find(t => t.task_type === bayTaskType);
  const candidateCompletedIso =
    lastLog.work_completed_at ||
    (currentTask && currentTask.is_completed ? currentTask.completed_at : null);
  const completedMs = candidateCompletedIso ? new Date(candidateCompletedIso).getTime() : Number.NaN;

  const isCompletedInThisVisit =
    !Number.isNaN(completedMs) &&
    (Number.isNaN(enterMs) || completedMs >= enterMs) &&
    (Number.isNaN(workStartMs) || completedMs >= workStartMs);

  if (isCompletedInThisVisit) {
    const queueOutSec = Math.max(0, Math.floor((evalMs - completedMs) / 1000));
    return { state: 'queue_out', seconds: queueOutSec, isPaused, isActiveBreak };
  }

  const activeSec = Number.isNaN(workStartMs)
    ? 0
    : Math.max(0, Math.floor((evalMs - workStartMs) / 1000));
  return { state: 'active', seconds: activeSec, isPaused, isActiveBreak };
};

/**
 * Computes modal overview timers: Net Labor TAT, Gross Intake TAT, and Active Bay Stage Duration.
 * Pure business calculation decoupled from UI component state.
 */
export const computeVehicleModalTimers = (vehicle: Vehicle): VehicleModalTimers => {
  const now = new Date();
  const effectiveEnd =
    !vehicle.is_finished && vehicle.is_paused && vehicle.paused_at
      ? new Date(Math.min(now.getTime(), new Date(vehicle.paused_at).getTime()))
      : getVehicleEffectiveEndDate(vehicle);

  // Net & Gross Elapsed Time since Intake (authoritatively uses server-frozen metrics if completed)
  const pausedSeconds = Math.max(0, Number(vehicle.paused_seconds) || 0);
  const frozenNet = Number(vehicle.net_tat_seconds);
  const netSec: number = vehicle.is_finished && !Number.isNaN(frozenNet) && frozenNet > 0
    ? frozenNet
    : Math.max(0, getNetWorkingSeconds(vehicle.intake_at, effectiveEnd) - pausedSeconds);

  const intakeMs = new Date(vehicle.intake_at).getTime();
  const frozenGross = Number(vehicle.gross_tat_seconds);
  const grossSec: number = vehicle.is_finished && !Number.isNaN(frozenGross) && frozenGross > 0
    ? frozenGross
    : (Number.isNaN(intakeMs) ? 0 : Math.max(0, Math.floor((effectiveEnd.getTime() - intakeMs) / 1000)));

  let stageDuration = '0m 00s';
  let stageDurationRaw = '0m 00s';
  const stage = resolveActiveStageMetrics(vehicle, now);

  if (stage.state === 'finished') {
    stageDuration = 'COMPLETED';
  } else if (stage.state === 'inspection') {
    stageDuration = 'READY';
  } else if (stage.state !== 'none') {
    const timeStr = formatDurationString(stage.seconds, true);
    if (stage.isPaused) {
      stageDuration = `⏸ HOLD · ${timeStr}`;
      stageDurationRaw = `⏸ ${timeStr}`;
    } else if (stage.state === 'idle' || stage.state === 'queue_out') {
      stageDuration = `IDLE · ${timeStr}`;
      stageDurationRaw = timeStr;
    } else if (stage.state === 'waiting') {
      stageDuration = `WAITING · ${timeStr}`;
      stageDurationRaw = timeStr;
    } else if (stage.isActiveBreak) {
      stageDuration = `⏸ ${timeStr}`;
      stageDurationRaw = `⏸ ${timeStr}`;
    } else {
      stageDuration = timeStr;
      stageDurationRaw = timeStr;
    }
  }

  return {
    totalElapsedStr: formatDurationString(netSec, false, false),
    grossElapsedStr: formatDurationString(grossSec, false, false),
    activeStageDuration: stageDuration,
    activeStageDurationRaw: stageDurationRaw,
  };
};

export interface StageBreakdownResult {
  netSec: number;
  grossSec: number;
  breakSec: number;
  idleSec: number;
  queueInSec: number;
  activeSec: number;
  queueOutSec: number;
  isIdle: boolean;
  pausedSec: number;
  isPaused: boolean;
  netStr: string;
  grossStr: string;
  breakNote: string | null;
  queueNote?: string | null;
}

export interface StageTimingResult {
  isIdle: boolean;
  idleSeconds: number; // Total idle (queueIn + queueOut)
  queueInSeconds: number; // Waiting for tech to start
  activeSeconds: number; // True mechanical labor
  queueOutSeconds: number; // Task done, waiting for dispatch
  breakSeconds: number; // Shift breaks
  totalStageSeconds: number;
  displaySeconds: number;
  displayText: string;
}

/**
 * Calculates 4-tier timing for a stage:
 * 1. Queue In (Pre-Idle): entered_at -> work_started_at
 * 2. Active Labor: work_started_at -> work_completed_at (excluding breaks)
 * 3. Queue Out (Post-Idle): work_completed_at -> exited_at
 * 4. Shift Breaks: overlap with scheduled breaks
 */
export const getStageTiming = (
  enteredAt?: string | null,
  workStartedAt?: string | null,
  exitedAt?: string | null,
  recordedIdleSeconds?: number,
  recordedDurationSeconds?: number,
  workCompletedAt?: string | null,
  pauseOptions?: { pausedSeconds?: number; isPaused?: boolean; pausedAt?: string | null }
): StageTimingResult => {
  if (!enteredAt) {
    return {
      isIdle: true,
      idleSeconds: 0,
      queueInSeconds: 0,
      activeSeconds: 0,
      queueOutSeconds: 0,
      breakSeconds: 0,
      totalStageSeconds: 0,
      displaySeconds: 0,
      displayText: '0m 00s',
    };
  }

  const enteredMs = new Date(enteredAt).getTime();
  const isClosed = Boolean(exitedAt);
  const pausedAtMs = pauseOptions?.pausedAt ? new Date(pauseOptions.pausedAt).getTime() : Number.NaN;
  const endMs = isClosed && exitedAt
    ? new Date(exitedAt).getTime()
    : pauseOptions?.isPaused && !Number.isNaN(pausedAtMs)
    ? Math.max(enteredMs, Math.min(Date.now(), pausedAtMs))
    : Date.now();
  const rawTotalSec = recordedDurationSeconds && recordedDurationSeconds > 0
    ? recordedDurationSeconds
    : Math.max(0, Math.floor((endMs - enteredMs) / 1000));

  const { breakSeconds } = getBreakOverlap(new Date(enteredAt), new Date(endMs));
  const pausedSec = Math.max(0, Math.floor(Number(pauseOptions?.pausedSeconds) || 0));
  // Deduct breaks and paused hold durations from operational stage duration
  const totalSec = Math.max(0, rawTotalSec - breakSeconds - pausedSec);

  // Case 1: Work hasn't started yet -> 100% Queue In (Pre-Idle, excluding breaks/pauses)
  if (!workStartedAt) {
    return {
      isIdle: true,
      idleSeconds: totalSec,
      queueInSeconds: totalSec,
      activeSeconds: 0,
      queueOutSeconds: 0,
      breakSeconds,
      totalStageSeconds: totalSec,
      displaySeconds: totalSec,
      displayText: formatDurationString(totalSec, true),
    };
  }

  // Work has started
  const workStartedMs = new Date(workStartedAt).getTime();
  const { breakSeconds: queueInBreakSec } = getBreakOverlap(new Date(enteredMs), new Date(workStartedMs));
  const queueInSec = Math.max(0, Math.floor((workStartedMs - enteredMs) / 1000) - queueInBreakSec);

  // Case 2: Work has completed during this stage (Task marked Done within this work window)
  const completedMs = workCompletedAt ? new Date(workCompletedAt).getTime() : Number.NaN;
  const isDoneInThisStage =
    !Number.isNaN(completedMs) &&
    completedMs >= workStartedMs &&
    completedMs <= endMs;

  if (isDoneInThisStage) {
    // Clamp completedMs between workStartedMs and endMs
    const validCompletedMs = Math.min(Math.max(completedMs, workStartedMs), endMs);
    const rawActiveSec = Math.max(0, Math.floor((validCompletedMs - workStartedMs) / 1000));
    const { breakSeconds: activeBreakSec } = getBreakOverlap(new Date(workStartedMs), new Date(validCompletedMs));
    const activeSec = Math.max(0, rawActiveSec - activeBreakSec);
    const { breakSeconds: queueOutBreakSec } = getBreakOverlap(new Date(validCompletedMs), new Date(endMs));
    const queueOutSec = Math.max(0, Math.floor((endMs - validCompletedMs) / 1000) - queueOutBreakSec);
    const totalIdleSec = queueInSec + queueOutSec;

    return {
      isIdle: false,
      idleSeconds: totalIdleSec,
      queueInSeconds: queueInSec,
      activeSeconds: activeSec,
      queueOutSeconds: queueOutSec,
      breakSeconds,
      totalStageSeconds: totalSec,
      displaySeconds: activeSec,
      displayText: isClosed
        ? formatDurationString(activeSec, true)
        : formatDurationString(queueOutSec, true),
    };
  }

  // Case 3: Work started and currently IN PROGRESS
  const rawActiveSec = Math.max(0, Math.floor((endMs - workStartedMs) / 1000));
  const { breakSeconds: activeBreakSec } = getBreakOverlap(new Date(workStartedMs), new Date(endMs));
  const activeSec = Math.max(0, rawActiveSec - activeBreakSec);

  return {
    isIdle: false,
    idleSeconds: queueInSec,
    queueInSeconds: queueInSec,
    activeSeconds: activeSec,
    queueOutSeconds: 0,
    breakSeconds,
    totalStageSeconds: totalSec,
    displaySeconds: activeSec,
    displayText: formatDurationString(activeSec, true),
  };
};

export const getActiveStageNetSeconds = (
  enteredAt?: string | null,
  exitedAt?: string | null
): number => {
  if (!enteredAt) return 0;
  const start = new Date(enteredAt);
  const end = exitedAt ? new Date(exitedAt) : new Date();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;

  return getNetWorkingSeconds(start, end);
};

export const getStageDurationBreakdown = (
  enteredAt?: string | null,
  exitedAt?: string | null,
  workStartedAt?: string | null,
  recordedIdleSeconds?: number,
  workCompletedAt?: string | null,
  pauseOptions?: { pausedSeconds?: number; isPaused?: boolean; pausedAt?: string | null }
): StageBreakdownResult => {
  if (!enteredAt) {
    return {
      netSec: 0,
      grossSec: 0,
      breakSec: 0,
      idleSec: 0,
      queueInSec: 0,
      activeSec: 0,
      queueOutSec: 0,
      isIdle: true,
      pausedSec: 0,
      isPaused: false,
      netStr: '0m',
      grossStr: '0m',
      breakNote: null,
    };
  }

  const pausedSec = Math.max(0, Math.floor(Number(pauseOptions?.pausedSeconds) || 0));
  const isPaused = Boolean(pauseOptions?.isPaused);
  const timing = getStageTiming(enteredAt, workStartedAt, exitedAt, recordedIdleSeconds, undefined, workCompletedAt, pauseOptions);
  const start = new Date(enteredAt);
  const pausedAtMs = pauseOptions?.pausedAt ? new Date(pauseOptions.pausedAt).getTime() : Number.NaN;
  const end = exitedAt
    ? new Date(exitedAt)
    : isPaused && !Number.isNaN(pausedAtMs)
    ? new Date(Math.max(start.getTime(), Math.min(Date.now(), pausedAtMs)))
    : new Date();

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return {
      netSec: 0,
      grossSec: 0,
      breakSec: 0,
      idleSec: timing.idleSeconds,
      queueInSec: timing.queueInSeconds,
      activeSec: timing.activeSeconds,
      queueOutSec: timing.queueOutSeconds,
      isIdle: timing.isIdle,
      pausedSec,
      isPaused,
      netStr: '0m',
      grossStr: '0m',
      breakNote: timing.isIdle ? '⏳ Waiting to start (Queue In)' : null,
    };
  }

  const grossSec = Math.floor((end.getTime() - start.getTime()) / 1000);
  const { breakSeconds, breakNames } = getBreakOverlap(start, end);
  const netSec = Math.max(0, grossSec - breakSeconds - pausedSec);

  let queueNote: string | null = null;
  if (timing.isIdle) {
    queueNote = `Idle: ${formatDurationString(timing.queueInSeconds, false)}`;
  } else {
    const parts: string[] = [];
    parts.push(`Active: ${formatDurationString(timing.activeSeconds, false)}`);
    if (timing.idleSeconds > 0) {
      parts.push(`Idle: ${formatDurationString(timing.idleSeconds, false)}`);
    }
    queueNote = parts.join(' · ');
  }

  const breakMins = Math.round(breakSeconds / 60);
  let breakNote: string | null = null;
  if (breakMins > 0 && breakNames.length > 0) {
    const breakNamesStr = breakNames.join(', ');
    breakNote = `Deducted ${breakMins}m ${breakNamesStr}`;
  }

  return {
    netSec,
    grossSec,
    breakSec: breakSeconds,
    idleSec: timing.idleSeconds,
    queueInSec: timing.queueInSeconds,
    activeSec: timing.activeSeconds,
    queueOutSec: timing.queueOutSeconds,
    isIdle: timing.isIdle,
    pausedSec,
    isPaused,
    netStr: formatDurationString(netSec, true),
    grossStr: formatDurationString(grossSec, false),
    breakNote,
    queueNote,
  };
};

/**
 * Computes live formatted timer strings for vehicles across bays.
 */
export const computeVehicleTimersMap = (vehicleList: Vehicle[], now: Date = new Date()): Record<string, string> => {
  const updated: Record<string, string> = {};

  vehicleList.forEach((v) => {
    const stage = resolveActiveStageMetrics(v, now);
    if (stage.state === 'finished') {
      updated[v.id] = 'COMPLETED';
      return;
    }
    if (stage.state === 'inspection') {
      updated[v.id] = 'READY';
      return;
    }
    if (stage.state === 'waiting') {
      const timeStr = formatDurationString(stage.seconds, true);
      updated[v.id] = stage.isPaused ? `⏸ HOLD · ${timeStr}` : `WAITING · ${timeStr}`;
      return;
    }
    if (stage.state === 'none') {
      updated[v.id] = '0m 00s';
      return;
    }

    const timeStr = formatDurationString(stage.seconds, true);
    if (stage.isPaused) {
      updated[v.id] = `⏸ HOLD · ${timeStr}`;
    } else if (stage.state === 'active' && stage.isActiveBreak) {
      updated[v.id] = `⏸ ${timeStr}`;
    } else {
      updated[v.id] = timeStr;
    }
  });

  return updated;
};

/**
 * Standard workshop vehicle queue sort:
 * 1. Urgent priority vehicles first (is_urgent = true)
 * 2. Pinned vehicles second (isPinned = true)
 * 3. General mode: FIFO intake / entry timestamp order (earliest time first, most time spent to least)
 *    Repairs mode: LIFO intake / entry timestamp order (latest time first, least time spent to most)
 */
export const sortWorkshopVehicles = (
  vehicles: Vehicle[],
  isPinnedFn?: (id: string) => boolean,
  mode: WorkshopMode = 'general'
): Vehicle[] => {
  return [...vehicles].sort((a, b) => {
    if (a.is_urgent && !b.is_urgent) return -1;
    if (!a.is_urgent && b.is_urgent) return 1;

    if (isPinnedFn) {
      const aPinned = isPinnedFn(a.id);
      const bPinned = isPinnedFn(b.id);
      if (aPinned && !bPinned) return -1;
      if (!aPinned && bPinned) return 1;
    }

    const lastLogA = a.stage_logs[a.stage_logs.length - 1];
    const lastLogB = b.stage_logs[b.stage_logs.length - 1];
    const timeA = lastLogA?.entered_at ? new Date(lastLogA.entered_at).getTime() : new Date(a.intake_at).getTime();
    const timeB = lastLogB?.entered_at ? new Date(lastLogB.entered_at).getTime() : new Date(b.intake_at).getTime();
    const safeA = Number.isNaN(timeA) ? 0 : timeA;
    const safeB = Number.isNaN(timeB) ? 0 : timeB;

    if (mode === 'repairs') {
      // In repair mode: least time spent to most time spent (newest / most recent entry first)
      return safeB - safeA;
    }
    // In general mode: most time spent to least time spent (FIFO / oldest entry first)
    return safeA - safeB;
  });
};

/**
 * Filters active inspection vehicles matching the current stream mode and search query.
 * Does not hide previous-day un-reconciled vehicles from the UI, preventing split-brain state
 * where Overview/Search counters include a vehicle that the Ready tab omits.
 */
export const filterReadyInspectionVehicles = (
  vehicles: Vehicle[],
  searchQuery: string,
  workshopMode: WorkshopMode
): Vehicle[] => {
  return vehicles.filter(v => {
    if (v.current_zone !== 'inspection' || v.is_finished) return false;
    const isRepairs = Boolean(v.has_additional_repairs);
    if (workshopMode === 'general' && isRepairs) return false;
    if (workshopMode === 'repairs' && !isRepairs) return false;
    return matchesVehicleSearch(v.vehicle_no, searchQuery);
  });
};



