import { useCallback, useMemo } from "react";
import { useVehicleState, useVehicleDispatch } from "../context/VehicleContext";
import { useUI } from "../context/UIContext";
import { usePermissions } from "./usePermissions";
import { usePinnedVehicles } from "./usePinnedVehicles";
import { useTheme } from "../context/ThemeContext";
import { BayZone, Vehicle } from "../types/vehicle";
import { Wrench, Droplets, Navigation, CheckCircle, Clock } from "lucide-react-native";
import { matchesVehicleSearch } from "../utils/searchUtils";
import { sortWorkshopVehicles } from "../utils/vehicleUtils";
import { APP_TERMINOLOGY } from "../constants/terminology";

export interface BayItem {
  id: BayZone;
  name: string;
  code: string;
  icon: any;
  color: string;
}

export const useFloorPlan = () => {
  const { vehicles, isLoading } = useVehicleState();
  const { setSelectedVehicle } = useVehicleDispatch();
  const { setIsAddModalOpen, isAddModalOpen, searchQuery, showMyVehiclesOnly, workshopMode } = useUI();
  const { canAddVehicle } = usePermissions();
  const { isPinned } = usePinnedVehicles();
  const { colors } = useTheme();

  const bays: BayItem[] = useMemo(() => [
    { id: "waiting", name: APP_TERMINOLOGY.stations.waiting.name, code: APP_TERMINOLOGY.stations.waiting.code, icon: Clock, color: colors.bayWaiting },
    { id: "workshop", name: APP_TERMINOLOGY.stations.workshop.name, code: APP_TERMINOLOGY.stations.workshop.code, icon: Wrench, color: colors.bayWorkshop },
    { id: "alignment", name: APP_TERMINOLOGY.stations.alignment.name, code: APP_TERMINOLOGY.stations.alignment.code, icon: Navigation, color: colors.bayAlignment },
    { id: "hoist", name: APP_TERMINOLOGY.stations.hoist.name, code: APP_TERMINOLOGY.stations.hoist.code, icon: Droplets, color: colors.bayHoist },
    { id: "inspection", name: APP_TERMINOLOGY.stations.inspection.name, code: APP_TERMINOLOGY.stations.inspection.code, icon: CheckCircle, color: colors.bayInspection },
  ], [colors]);

  // Single-pass memoized filtering and sorting per bay (avoids re-filtering and re-sorting in FloorPlan2D)
  const { vehiclesByZone, totalMatchingVehicles, totalVisiblePinned } = useMemo(() => {
    const map = new Map<BayZone, Vehicle[]>();
    const q = searchQuery.toLowerCase().trim();
    const hasSearch = q.length > 0;

    const filtered = vehicles.filter(v => {
      if (v.is_finished) return false;
      const isRepairs = Boolean(v.has_additional_repairs);
      if (workshopMode === 'general' && isRepairs) return false;
      if (workshopMode === 'repairs' && !isRepairs) return false;
      if (!hasSearch) return true;
      const tech = (v.assigned_tech || '').toLowerCase();
      return matchesVehicleSearch(v.vehicle_no, searchQuery) || tech.includes(q);
    });

    let visiblePinned = 0;
    (['waiting', 'workshop', 'hoist', 'alignment', 'inspection'] as BayZone[]).forEach(z => {
      const bayList = filtered.filter(v => v.current_zone === z);
      const visibleList = showMyVehiclesOnly ? bayList.filter(v => isPinned(v.id)) : bayList;
      visiblePinned += visibleList.length;
      map.set(z, sortWorkshopVehicles(visibleList, isPinned, workshopMode));
    });

    return {
      vehiclesByZone: map,
      totalMatchingVehicles: filtered.length,
      totalVisiblePinned: visiblePinned,
    };
  }, [vehicles, searchQuery, workshopMode, showMyVehiclesOnly, isPinned]);

  const getVehiclesInZone = useCallback(
    (zoneId: BayZone) => vehiclesByZone.get(zoneId) || [],
    [vehiclesByZone]
  );

  const isSearchActive = searchQuery.trim() !== "";

  return {
    bays,
    elapsedTimes: {} as Record<string, string>,
    isLoading,
    searchQuery,
    showMyVehiclesOnly,
    workshopMode,
    isSearchActive,
    totalMatchingVehicles,
    totalVisiblePinned,
    canAddVehicle,
    isAddModalOpen,
    setSelectedVehicle,
    setIsAddModalOpen,
    getVehiclesInZone,
  };
};
