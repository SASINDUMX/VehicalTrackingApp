import { useState, useMemo } from "react";
import { useVehicleState, useVehicleDispatch } from "../context/VehicleContext";
import { useUI } from "../context/UIContext";
import { usePermissions } from "./usePermissions";
import { filterReadyInspectionVehicles } from "../utils/vehicleUtils";

export const useAdvisorInspection = () => {
  const { vehicles, isLoading } = useVehicleState();
  const { finishVehicleJobSheet, setSelectedVehicle } = useVehicleDispatch();
  const { searchQuery, showMyVehiclesOnly, workshopMode } = useUI();
  const { canFinishJob } = usePermissions();
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  const toggleExpand = (id: string) => {
    setExpandedCards(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const readyVehicles = useMemo(
    () => filterReadyInspectionVehicles(vehicles, searchQuery, workshopMode),
    [vehicles, searchQuery, workshopMode]
  );

  return {
    readyVehicles,
    expandedCards,
    searchQuery,
    showMyVehiclesOnly,
    canFinishJob,
    toggleExpand,
    finishVehicleJobSheet,
    setSelectedVehicle,
    isLoading,
    workshopMode,
  };
};
