import { useState, useMemo } from "react";
import { useVehicles } from "../context/VehicleContext";
import { usePermissions } from "./usePermissions";
import { matchesVehicleSearch } from "../utils/searchUtils";
import { getSriLankaTodayString, getSriLankaDayStartISO } from "../utils/workshopHoursUtils";

export const useAdvisorInspection = () => {
  const { vehicles, finishVehicleJobSheet, setSelectedVehicle, searchQuery, showMyVehiclesOnly, isLoading, workshopMode } = useVehicles();
  const { canFinishJob } = usePermissions();
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  const toggleExpand = (id: string) => {
    setExpandedCards(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const readyVehicles = useMemo(() => {
    const startOfTodayISO = getSriLankaDayStartISO(getSriLankaTodayString());
    const startOfToday = new Date(startOfTodayISO);

    return vehicles.filter(v => {
      const isReady = v.current_zone === "inspection" && !v.is_finished;
      if (!isReady) return false;
      const isRepairs = Boolean(v.has_additional_repairs);
      if (workshopMode === 'general' && isRepairs) return false;
      if (workshopMode === 'repairs' && !isRepairs) return false;
      const d = new Date(v.intake_at || v.created_at);
      // Auto-clear: previous-day general service inspection vehicles are rolled over (repair vehicles stay multi-day)
      if (!isRepairs && !Number.isNaN(d.getTime()) && d < startOfToday) {
        return false;
      }
      return matchesVehicleSearch(v.vehicle_no, searchQuery);
    });
  }, [vehicles, searchQuery, workshopMode]);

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
