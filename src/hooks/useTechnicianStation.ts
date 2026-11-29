import { useState, useMemo } from "react";
import { useVehicleState, useVehicleDispatch } from "../context/VehicleContext";
import { useUI } from "../context/UIContext";
import { usePermissions } from "./usePermissions";
import { BayZone, TaskType } from "../types/vehicle";
import { matchesVehicleSearch } from "../utils/searchUtils";
import { getTaskTypeForBay, sortWorkshopVehicles } from "../utils/vehicleUtils";

export interface PendingTransfer {
  vehicleId: string;
  vehicleNo: string;
  targetZone: BayZone;
  targetZoneName: string;
  autoCompleteTaskName?: string | null;
}

export const useTechnicianStation = () => {
  const { vehicles, activeTab, isLoading } = useVehicleState();
  const { toggleTaskCompletion, transferVehicleZone, startStageWork, setSelectedVehicle } = useVehicleDispatch();
  const { searchQuery, showMyVehiclesOnly, workshopMode } = useUI();
  const { canMarkTaskDone, canTransferVehicle: globalCanTransfer, canStartWork, canManageBay, currentRole, displayName } = usePermissions();

  const activeBay: BayZone = (activeTab === 'hoist' || activeTab === 'alignment') ? activeTab : 'workshop';
  const techName = displayName;
  const activeTaskType: TaskType = getTaskTypeForBay(activeBay);

  // A foreman can only dispatch/transfer vehicles out of bays they actually manage
  const canTransferVehicle = globalCanTransfer && canManageBay(activeBay);

  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [pendingTransfer, setPendingTransfer] = useState<PendingTransfer | null>(null);
  const [isDispatching, setIsDispatching] = useState<boolean>(false);
  const [startingWorkVehicleIds, setStartingWorkVehicleIds] = useState<Record<string, boolean>>({});

  const toggleExpand = (id: string) => {
    setExpandedCards(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const handleStartWork = async (vehicleId: string) => {
    if (startingWorkVehicleIds[vehicleId]) return;
    setStartingWorkVehicleIds(prev => ({ ...prev, [vehicleId]: true }));
    try {
      await startStageWork(vehicleId, techName);
    } finally {
      setStartingWorkVehicleIds(prev => {
        const next = { ...prev };
        delete next[vehicleId];
        return next;
      });
    }
  };

  const handleRequestTransfer = (
    vehicleId: string,
    vehicleNo: string,
    targetZone: BayZone,
    targetZoneName: string,
    autoCompleteTaskName?: string | null
  ) => {
    if (isDispatching) return;
    setPendingTransfer({ vehicleId, vehicleNo, targetZone, targetZoneName, autoCompleteTaskName });
  };

  const handleConfirmTransfer = async () => {
    if (pendingTransfer && !isDispatching) {
      setIsDispatching(true);
      try {
        const success = await transferVehicleZone(pendingTransfer.vehicleId, pendingTransfer.targetZone, pendingTransfer.targetZoneName, techName);
        if (success) {
          setPendingTransfer(null);
        }
      } finally {
        setIsDispatching(false);
      }
    }
  };

  const bayVehicles = useMemo(() => {
    const list = vehicles.filter(v => {
      if (v.current_zone !== activeBay || v.is_finished) return false;
      const isRepairs = Boolean(v.has_additional_repairs);
      if (workshopMode === 'general' && isRepairs) return false;
      if (workshopMode === 'repairs' && !isRepairs) return false;
      return matchesVehicleSearch(v.vehicle_no, searchQuery);
    });
    return sortWorkshopVehicles(list, undefined, workshopMode);
  }, [vehicles, activeBay, searchQuery, workshopMode]);

  return {
    activeBay,
    techName,
    activeTaskType,
    bayVehicles,
    workshopMode,
    elapsedTimes: {} as Record<string, string>,
    expandedCards,
    pendingTransfer,
    isDispatching,
    isLoading,
    searchQuery,
    showMyVehiclesOnly,
    currentRole,
    canMarkTaskDone,
    canTransferVehicle,
    canStartWork,
    startingWorkVehicleIds,
    toggleExpand,
    toggleTaskCompletion,
    startStageWork,
    handleStartWork,
    setSelectedVehicle,
    setPendingTransfer,
    handleRequestTransfer,
    handleConfirmTransfer,
  };
};
