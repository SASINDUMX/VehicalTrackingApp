import { useState, useEffect, useCallback } from "react";
import { getNetWorkingSeconds, getCurrentActiveBreak } from "../utils/workshopHoursUtils";
import { formatDurationString, computeVehicleModalTimers, resolveActiveStageMetrics, VehicleModalTimers } from "../utils/vehicleUtils";
import { Vehicle } from "../types/vehicle";

export const formatDurationSec = (seconds: number): string => {
  return formatDurationString(seconds, true, true);
};

// Module-level synchronized 1Hz clock pulse for all workshop cards
type ClockListener = (now: Date) => void;
const clockListeners = new Set<ClockListener>();
let globalClockInterval: NodeJS.Timeout | null = null;

const startClockIfNecessary = () => {
  if (globalClockInterval === null && clockListeners.size > 0) {
    globalClockInterval = setInterval(() => {
      const now = new Date();
      clockListeners.forEach(listener => {
        try {
          listener(now);
        } catch { /* ignore individual listener error */ }
      });
    }, 1000);
  }
};

const stopClockIfEmpty = () => {
  if (clockListeners.size === 0 && globalClockInterval !== null) {
    clearInterval(globalClockInterval);
    globalClockInterval = null;
  }
};

const subscribeToClock = (listener: ClockListener): (() => void) => {
  clockListeners.add(listener);
  startClockIfNecessary();
  return () => {
    clockListeners.delete(listener);
    stopClockIfEmpty();
  };
};

export const useElapsedTimer = (startDateStr?: string | null): string => {
  const computeCurrent = useCallback((now: Date = new Date()): string => {
    if (!startDateStr) return "0m 00s";
    const netSec = getNetWorkingSeconds(startDateStr, now);
    const timeStr = formatDurationSec(netSec);
    const activeBreak = getCurrentActiveBreak(now);
    if (activeBreak) {
      return `⏸ ${timeStr}`;
    }
    return timeStr;
  }, [startDateStr]);

  const [elapsedStr, setElapsedStr] = useState<string>(() => computeCurrent());

  useEffect(() => {
    if (!startDateStr) {
      setElapsedStr("0m 00s");
      return;
    }

    setElapsedStr(computeCurrent());

    // Subscribe to unified 1Hz clock pulse (eliminates N-interval CPU and battery throttling)
    const unsubscribe = subscribeToClock((now) => {
      setElapsedStr(computeCurrent(now));
    });

    return unsubscribe;
  }, [startDateStr, computeCurrent]);

  return elapsedStr;
};

/**
 * High-performance, zero-rerender vehicle stage timer hook.
 * Computes live stage duration text and subscribes to the unified 1Hz clock.
 * Disconnects immediately when vehicle is finished or in inspection (0 intervals).
 */
export const useVehicleTimer = (vehicle?: import('../types/vehicle').Vehicle | null): string => {
  const computeCurrent = useCallback((now: Date = new Date()): string => {
    if (!vehicle) return '0m 00s';
    const stage = resolveActiveStageMetrics(vehicle, now);
    if (stage.state === 'finished') return 'COMPLETED';
    if (stage.state === 'inspection') return 'READY';
    if (stage.state === 'none') return '0m 00s';

    const timeStr = formatDurationSec(stage.seconds);
    if (stage.isPaused) {
      return `⏸ HOLD · ${timeStr}`;
    }
    if (stage.state === 'active' && stage.isActiveBreak) {
      return `⏸ ${timeStr}`;
    }
    return timeStr;
  }, [vehicle]);

  const [timerStr, setTimerStr] = useState<string>(() => computeCurrent());

  useEffect(() => {
    if (!vehicle || vehicle.is_finished || vehicle.current_zone === 'inspection') {
      setTimerStr(vehicle?.is_finished ? 'COMPLETED' : (vehicle?.current_zone === 'inspection' ? 'READY' : '0m 00s'));
      return;
    }

    setTimerStr(computeCurrent());
    const unsubscribe = subscribeToClock((now) => {
      setTimerStr(computeCurrent(now));
    });

    return unsubscribe;
  }, [vehicle, computeCurrent]);

  return timerStr;
};

const EMPTY_MODAL_TIMERS: VehicleModalTimers = {
  totalElapsedStr: '0m 00s',
  grossElapsedStr: '0m 00s',
  activeStageDuration: '0m 00s',
  activeStageDurationRaw: '0m 00s',
};

/**
 * Modal timer hook backed by the shared 1Hz clock (no duplicate per-modal interval).
 * Automatically skips ticking when the modal is closed, editing, or the job is finished.
 */
export const useVehicleModalTimers = (
  vehicle: Vehicle | null,
  paused: boolean = false
): VehicleModalTimers => {
  const [timers, setTimers] = useState<VehicleModalTimers>(() =>
    vehicle ? computeVehicleModalTimers(vehicle) : EMPTY_MODAL_TIMERS
  );

  useEffect(() => {
    if (!vehicle) {
      setTimers(EMPTY_MODAL_TIMERS);
      return;
    }
    setTimers(computeVehicleModalTimers(vehicle));

    if (paused || vehicle.is_finished) {
      return;
    }

    return subscribeToClock(() => {
      setTimers(computeVehicleModalTimers(vehicle));
    });
  }, [vehicle, paused]);

  return timers;
};

