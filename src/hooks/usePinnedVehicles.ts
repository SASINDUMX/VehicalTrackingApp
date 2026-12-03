import { useState, useCallback, useEffect } from 'react';
import { safeStorage } from '../lib/supabase';
import { getSriLankaTodayString } from '../utils/workshopHoursUtils';

const getPinKey = () => `um_pins_${getSriLankaTodayString()}`;

let currentPinDateKey: string = getPinKey();

const loadPins = (): Set<string> => {
  const key = getPinKey();
  currentPinDateKey = key;
  try {
    const raw = safeStorage.getItem(key);
    return raw ? new Set<string>(JSON.parse(raw)) : new Set<string>();
  } catch {
    return new Set<string>();
  }
};

// Global in-memory cache and listeners for fast, synchronized updates across components
let inMemoryPins: Set<string> = loadPins();
const listeners = new Set<(pins: Set<string>) => void>();

const ensureTodayPins = () => {
  const todayKey = getPinKey();
  if (todayKey !== currentPinDateKey) {
    inMemoryPins = loadPins();
  }
};

const broadcastPins = (pins: Set<string>) => {
  currentPinDateKey = getPinKey();
  inMemoryPins = pins;
  try {
    safeStorage.setItem(currentPinDateKey, JSON.stringify([...pins]));
  } catch { /* ignore */ }
  listeners.forEach(listener => listener(new Set(pins)));
};

export const clearPinnedCache = () => {
  inMemoryPins = new Set<string>();
  currentPinDateKey = getPinKey();
  listeners.forEach(listener => listener(new Set()));
};

export const usePinnedVehicles = () => {
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => {
    ensureTodayPins();
    return new Set(inMemoryPins);
  });

  useEffect(() => {
    ensureTodayPins();
    setPinnedIds(new Set(inMemoryPins));
    const handleUpdate = (updated: Set<string>) => {
      setPinnedIds(updated);
    };
    listeners.add(handleUpdate);
    return () => {
      listeners.delete(handleUpdate);
    };
  }, []);

  const togglePin = useCallback((vehicleId: string) => {
    ensureTodayPins();
    const next = new Set(inMemoryPins);
    if (next.has(vehicleId)) {
      next.delete(vehicleId);
    } else {
      next.add(vehicleId);
    }
    broadcastPins(next);
  }, []);

  const isPinned = useCallback((vehicleId: string) => pinnedIds.has(vehicleId), [pinnedIds]);

  return { pinnedIds, togglePin, isPinned };
};
