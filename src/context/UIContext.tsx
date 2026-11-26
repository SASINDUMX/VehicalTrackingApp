import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { hapticService } from '../lib/haptics';
import { safeStorage } from '../lib/supabase';

export type WorkshopMode = 'general' | 'repairs';

export interface VehicleNoteModalData {
  vehicleNo: string;
  isUrgent?: boolean;
  urgentNote?: string | null;
  remarks?: string | null;
}

// Keep UrgentModalData alias for backwards compatibility
export type UrgentModalData = VehicleNoteModalData;

export interface UIContextType {
  // Modal Visibility Flags
  isAddModalOpen: boolean;
  setIsAddModalOpen: (open: boolean) => void;
  isConfigModalOpen: boolean;
  setIsConfigModalOpen: (open: boolean) => void;
  isReportsModalOpen: boolean;
  setIsReportsModalOpen: (open: boolean) => void;
  activeReportsTab: 'kpi' | 'audit';
  setActiveReportsTab: (tab: 'kpi' | 'audit') => void;
  isCalculationInfoOpen: boolean;
  setIsCalculationInfoOpen: (open: boolean) => void;
  reportsRefreshTrigger: number;
  triggerReportsRefresh: () => void;

  // Search Query
  searchQuery: string;
  setSearchQuery: (query: string) => void;

  // Stream Mode: General vs Repairs
  workshopMode: WorkshopMode;
  setWorkshopMode: (mode: WorkshopMode) => void;

  // Filter: All vs My (Pinned) Vehicles
  showMyVehiclesOnly: boolean;
  setShowMyVehiclesOnly: (show: boolean) => void;

  // Vehicle Note / Urgent Callout Modal
  vehicleNoteModalData: VehicleNoteModalData | null;
  showVehicleNotes: (data: VehicleNoteModalData) => void;
  hideVehicleNotes: () => void;

  // Backwards compatibility aliases
  urgentModalData: VehicleNoteModalData | null;
  showUrgentNote: (vehicleNo: string, note?: string | null) => void;
  hideUrgentNote: () => void;
}

const UIContext = createContext<UIContextType | undefined>(undefined);

export const UIProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [isAddModalOpen, setIsAddModalOpen] = useState<boolean>(false);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState<boolean>(false);
  const [isReportsModalOpen, setIsReportsModalOpen] = useState<boolean>(false);
  const [activeReportsTab, setActiveReportsTab] = useState<'kpi' | 'audit'>('kpi');
  const [isCalculationInfoOpen, setIsCalculationInfoOpen] = useState<boolean>(false);
  const [reportsRefreshTrigger, setReportsRefreshTrigger] = useState<number>(0);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [workshopMode, setWorkshopModeState] = useState<WorkshopMode>(() => {
    try {
      const saved = safeStorage.getItem('um_workshop_mode');
      if (saved === 'repairs' || saved === 'general') return saved;
    } catch {
      /* ignore */
    }
    return 'general';
  });

  const setWorkshopMode = useCallback((mode: WorkshopMode) => {
    try { hapticService.triggerLightHaptic(); } catch { /* ignore */ }
    setWorkshopModeState(mode);
    try {
      safeStorage.setItem('um_workshop_mode', mode);
    } catch {
      /* ignore */
    }
  }, []);

  const [showMyVehiclesOnly, setShowMyVehiclesOnly] = useState<boolean>(false);
  const [vehicleNoteModalData, setVehicleNoteModalData] = useState<VehicleNoteModalData | null>(null);

  const triggerReportsRefresh = useCallback(() => {
    setReportsRefreshTrigger(prev => prev + 1);
  }, []);

  const showVehicleNotes = useCallback((data: VehicleNoteModalData) => {
    try { hapticService.triggerLightHaptic(); } catch { /* ignore */ }
    setVehicleNoteModalData(data);
  }, []);

  const hideVehicleNotes = useCallback(() => {
    setVehicleNoteModalData(null);
  }, []);

  const showUrgentNote = useCallback((vehicleNo: string, note?: string | null) => {
    showVehicleNotes({ vehicleNo, isUrgent: true, urgentNote: note || '' });
  }, [showVehicleNotes]);

  const hideUrgentNote = useCallback(() => {
    hideVehicleNotes();
  }, [hideVehicleNotes]);

  return (
    <UIContext.Provider
      value={{
        isAddModalOpen,
        setIsAddModalOpen,
        isConfigModalOpen,
        setIsConfigModalOpen,
        isReportsModalOpen,
        setIsReportsModalOpen,
        activeReportsTab,
        setActiveReportsTab,
        isCalculationInfoOpen,
        setIsCalculationInfoOpen,
        reportsRefreshTrigger,
        triggerReportsRefresh,
        searchQuery,
        setSearchQuery,
        workshopMode,
        setWorkshopMode,
        showMyVehiclesOnly,
        setShowMyVehiclesOnly,
        vehicleNoteModalData,
        showVehicleNotes,
        hideVehicleNotes,
        urgentModalData: vehicleNoteModalData,
        showUrgentNote,
        hideUrgentNote,
      }}
    >
      {children}
    </UIContext.Provider>
  );
};

export const useUI = (): UIContextType => {
  const ctx = useContext(UIContext);
  if (!ctx) {
    throw new Error('useUI must be used within an UIProvider');
  }
  return ctx;
};
