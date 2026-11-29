import React, { useState, useMemo, useEffect, useRef } from 'react';
import { View, TouchableOpacity, StyleSheet, ScrollView, Text } from 'react-native';
import { ArrowLeft, Download, Printer } from 'lucide-react-native';
import { useVehicleState, useVehicleDispatch } from '../../context/VehicleContext';
import { useUI } from '../../context/UIContext';
import { useAuth } from '../../context/AuthContext';
import { useTheme } from '../../context/ThemeContext';
import { usePermissions } from '../../hooks/usePermissions';
import { vehicleService } from '../../services/vehicleService';
import { Vehicle } from '../../types/vehicle';
import {
  DateFilterPreset,
  StatusFilterPreset,
  ReportKPIs,
  ServerReportRecord,
  filterVehiclesForReport,
  getDatePresetRangeDescription,
  calculateReportKPIs,
  computeStreamSummaryKPIs,
  exportServiceLogsToCSV,
  exportServiceLogsToPDF,
} from '../../utils/reportExportUtils';
import { getSriLankaTodayString, getSriLankaDateString, getSriLankaDayStartISO, getSriLankaDayEndISO } from '../../utils/workshopHoursUtils';
import { ReportsFilterBar } from './ReportsFilterBar';
import { ReportsKPIGrid } from './ReportsKPIGrid';
import { ReportsTableView } from './ReportsTableView';
import { ReportsCalculationInfoModal } from './ReportsCalculationInfoModal';
import { AuditTrailView } from './AuditTrailView';

const DATE_PRESETS: { id: DateFilterPreset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7days', label: 'Last 7 Days' },
  { id: 'month', label: 'This Month' },
  { id: '3months', label: 'Last 3 Months' },
];

const STATUS_PRESETS: { id: StatusFilterPreset; label: string }[] = [
  { id: 'all', label: 'All Status' },
  { id: 'completed', label: 'Completed Only' },
  { id: 'in_progress', label: 'In Progress Only' },
];

export const ServiceReportsModal: React.FC = () => {
  const { vehicles } = useVehicleState();
  const { fetchHistoricalVehicles } = useVehicleDispatch();
  const {
    setIsReportsModalOpen,
    activeReportsTab,
    isCalculationInfoOpen,
    setIsCalculationInfoOpen,
    reportsRefreshTrigger,
    workshopMode,
    showToast,
  } = useUI();
  const { activeBranchId } = useAuth();
  const { colors, isDark } = useTheme();
  const { canViewAuditLogs } = usePermissions();

  const [reportStream, setReportStream] = useState<'general' | 'repairs'>(() => workshopMode || 'general');

  useEffect(() => {
    setReportStream(workshopMode || 'general');
  }, [workshopMode]);

  const [datePreset, setDatePreset] = useState<DateFilterPreset>('today');
  const [statusPreset, setStatusPreset] = useState<StatusFilterPreset>('all');
  const [reportVehicles, setReportVehicles] = useState<Vehicle[]>(vehicles);
  const [isLoadingReport, setIsLoadingReport] = useState<boolean>(false);

  // Initialize with today's date formatted as YYYY-MM-DD in Asia/Colombo
  const [customDate, setCustomDate] = useState<string>(() => getSriLankaTodayString());
  const [customEndDate, setCustomEndDate] = useState<string>(() => getSriLankaTodayString());

  const [serverKPIs, setServerKPIs] = useState<ReportKPIs | null>(null);
  const [serverRecords, setServerRecords] = useState<ServerReportRecord[] | null>(null);

  const handleSelectPreset = (presetId: DateFilterPreset) => {
    const now = new Date();
    const todayStr = getSriLankaTodayString(now);

    if (presetId === 'today') {
      setCustomDate(todayStr);
      setCustomEndDate(todayStr);
    } else if (presetId === 'yesterday') {
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const yStr = getSriLankaDateString(yesterday);
      setCustomDate(yStr);
      setCustomEndDate(yStr);
    } else if (presetId === '7days') {
      const past7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      setCustomDate(getSriLankaDateString(past7));
      setCustomEndDate(todayStr);
    } else if (presetId === 'month') {
      const slParts = todayStr.split('-').map(Number);
      const firstOfMonthStr = `${slParts[0]}-${String(slParts[1]).padStart(2, '0')}-01`;
      setCustomDate(firstOfMonthStr);
      setCustomEndDate(todayStr);
    } else if (presetId === '3months') {
      const slParts = todayStr.split('-').map(Number);
      const past3Mo = new Date(slParts[0], slParts[1] - 1 - 3, slParts[2]);
      setCustomDate(getSriLankaDateString(past3Mo));
      setCustomEndDate(todayStr);
    }
    setDatePreset(presetId);
  };

  const handleCustomDateChange = (fromStr: string) => {
    setCustomDate(fromStr);
    setDatePreset('custom');
  };

  const handleCustomEndDateChange = (toStr: string) => {
    setCustomEndDate(toStr);
    setDatePreset('custom');
  };

  const vehiclesRef = useRef(vehicles);
  useEffect(() => {
    vehiclesRef.current = vehicles;
  }, [vehicles]);

  // Fetch historical data whenever dates or status change
  useEffect(() => {
    let isCancelled = false;
    setServerKPIs(null);
    setServerRecords(null);

    let startDate: string | null = null;
    let endDate: string | null = null;

    const startStr = customDate.trim();
    const endStr = customEndDate.trim();

    if (startStr) {
      startDate = getSriLankaDayStartISO(startStr);
    }

    if (endStr) {
      endDate = getSriLankaDayEndISO(endStr);
    } else if (startDate) {
      // Single-day filter: End date defaults to end of the start day
      endDate = getSriLankaDayEndISO(startStr);
    }

    setIsLoadingReport(true);

    // Primary: Call the hardened PostgreSQL get_service_report_data RPC
    vehicleService
      .fetchReportData({
        startDate,
        endDate,
        status: statusPreset,
        branchId: activeBranchId,
      })
      .then((res) => {
        if (!isCancelled && res) {
          if (res.kpis) setServerKPIs(res.kpis as ReportKPIs);
          if (Array.isArray(res.records)) {
            setServerRecords(res.records as ServerReportRecord[]);
            setIsLoadingReport(false);
            return;
          }
        }

        // Fallback: If RPC not yet applied, fallback to raw vehicles fetch
        const slToday = getSriLankaTodayString();
        const isTodayRange = customDate === slToday && customEndDate === slToday;
        if (isTodayRange) {
          setReportVehicles(vehiclesRef.current);
          setIsLoadingReport(false);
        } else {
          fetchHistoricalVehicles(datePreset, startDate || undefined, endDate || undefined)
            .then((data) => {
              if (!isCancelled) setReportVehicles(data);
            })
            .finally(() => {
              if (!isCancelled) setIsLoadingReport(false);
            });
        }
      })
      .catch(() => {
        if (isCancelled) return;
        const slToday = getSriLankaTodayString();
        const isTodayRange = customDate === slToday && customEndDate === slToday;
        if (isTodayRange) {
          setReportVehicles(vehiclesRef.current);
          setIsLoadingReport(false);
        } else {
          fetchHistoricalVehicles(datePreset, startDate || undefined, endDate || undefined)
            .then((data) => {
              if (!isCancelled) setReportVehicles(data);
            })
            .finally(() => {
              if (!isCancelled) setIsLoadingReport(false);
            });
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [customDate, customEndDate, statusPreset, fetchHistoricalVehicles, datePreset, reportsRefreshTrigger, activeBranchId]);

  const filteredVehicles = useMemo(() => {
    if (serverRecords) {
      return serverRecords;
    }

    let customRange: { start: string; end?: string } | undefined = undefined;
    const startStr = customDate.trim();
    const endStr = customEndDate.trim();
    if (startStr) {
      customRange = { start: startStr, end: endStr || startStr };
    }
    return filterVehiclesForReport(reportVehicles, datePreset, statusPreset, customRange);
  }, [serverRecords, reportVehicles, statusPreset, datePreset, customDate, customEndDate]);

  const streamFilteredVehicles = useMemo(() => {
    return filteredVehicles.filter(v => {
      const isRepairs = Boolean(v.has_additional_repairs);
      if (reportStream === 'general' && isRepairs) return false;
      if (reportStream === 'repairs' && !isRepairs) return false;
      return true;
    });
  }, [filteredVehicles, reportStream]);

  // Server KPIs are authoritative: computed directly in PostgreSQL.
  // Falls back to client calculation only if offline or RPC is unavailable,
  // but NEVER while a server query is in-flight (avoids stale number flashing).
  const kpis = useMemo(() => {
    if (isLoadingReport) {
      return null;
    }
    if (
      serverKPIs &&
      serverKPIs.workshopBay &&
      serverKPIs.alignmentBay &&
      serverKPIs.hoistBay
    ) {
      return computeStreamSummaryKPIs(streamFilteredVehicles, serverKPIs);
    }
    return calculateReportKPIs(streamFilteredVehicles as any);
  }, [isLoadingReport, serverKPIs, streamFilteredVehicles]);

  const effectiveExportKPIs = useMemo<ReportKPIs>(() => {
    if (kpis) return kpis;
    return calculateReportKPIs(streamFilteredVehicles as any);
  }, [kpis, streamFilteredVehicles]);

  const dateRangeInfo = useMemo(() => {
    return getDatePresetRangeDescription(datePreset, customDate, customEndDate);
  }, [datePreset, customDate, customEndDate]);

  const isMultiDate = dateRangeInfo.isMultiDate;
  const activeStatusLabel = STATUS_PRESETS.find((s) => s.id === statusPreset)?.label || 'All Status';
  const activeFilterLabel = `${dateRangeInfo.label} (${dateRangeInfo.rangeStr}) · ${activeStatusLabel} · ${reportStream === 'repairs' ? 'Major Repairs' : 'Workshop'}`;

  return (
    <View style={[styles.outerContainer, { backgroundColor: colors.background }]}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.contentContainer}
        showsVerticalScrollIndicator={true}
      >
        {canViewAuditLogs && activeReportsTab === 'audit' ? (
          <AuditTrailView />
        ) : (
          <>
            {/* Filter Bar with Stream Selector */}
            <ReportsFilterBar
              reportStream={reportStream}
              onSelectReportStream={setReportStream}
              datePreset={datePreset}
              statusPreset={statusPreset}
              customDate={customDate}
              customEndDate={customEndDate}
              dateRangeStr={dateRangeInfo.rangeStr}
              datePresets={DATE_PRESETS}
              statusPresets={STATUS_PRESETS}
              onSelectDatePreset={handleSelectPreset}
              onSelectStatusPreset={setStatusPreset}
              onCustomDateChange={handleCustomDateChange}
              onCustomEndDateChange={handleCustomEndDateChange}
            />

            {/* Executive KPI Metric Cards (Omitted in Repairs Mode for clean clutter-free reporting) */}
            {reportStream === 'general' && (
              <ReportsKPIGrid kpis={kpis} isLoading={isLoadingReport} />
            )}

            {/* Table Preview */}
            <ReportsTableView
              filteredVehicles={streamFilteredVehicles}
              isLoadingReport={isLoadingReport}
              isMultiDate={isMultiDate}
              reportStream={reportStream}
            />
          </>
        )}
      </ScrollView>

      {/* Sticky Bottom Action Footer */}
      {(!canViewAuditLogs || activeReportsTab === 'kpi') && (
        <View
          style={[
            styles.stickyFooter,
            { backgroundColor: colors.surface, borderTopColor: colors.borderGlass },
          ]}
        >
          <View style={styles.stickyFooterLeft}>
            <TouchableOpacity
              style={[
                styles.exportBtn,
                {
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)',
                  borderWidth: 1,
                  borderColor: colors.borderGlass,
                },
              ]}
              onPress={() => setIsReportsModalOpen(false)}
              activeOpacity={0.8}
            >
              <ArrowLeft size={15} color={colors.textPrimary} />
              <Text style={[styles.exportBtnText, { color: colors.textPrimary }]}>Back</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.stickyFooterRight}>
            <TouchableOpacity
              style={[
                styles.exportBtn,
                { backgroundColor: colors.success, opacity: isLoadingReport ? 0.6 : 1 },
              ]}
              disabled={isLoadingReport}
              onPress={() => exportServiceLogsToCSV(streamFilteredVehicles, activeFilterLabel, effectiveExportKPIs, reportStream)}
              activeOpacity={0.8}
            >
              <Download size={15} color="#ffffff" />
              <Text style={styles.exportBtnText}>Download Excel</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.exportBtn,
                { backgroundColor: colors.primary, opacity: isLoadingReport ? 0.6 : 1 },
              ]}
              disabled={isLoadingReport}
              onPress={() => {
                const opened = exportServiceLogsToPDF(streamFilteredVehicles, effectiveExportKPIs, activeFilterLabel, reportStream);
                if (!opened) {
                  showToast('Popup Blocked', 'Please allow popups for this site to print or save the PDF report.', 'warning');
                }
              }}
              activeOpacity={0.8}
            >
              <Printer size={15} color="#ffffff" />
              <Text style={styles.exportBtnText}>Export PDF</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Audit & Calculation Standard Modal */}
      <ReportsCalculationInfoModal
        visible={isCalculationInfoOpen}
        onClose={() => setIsCalculationInfoOpen(false)}
      />
    </View>
  );
};

export { ServiceReportsModal as ServiceReportsScreen };

const styles = StyleSheet.create({
  outerContainer: {
    flex: 1,
    position: 'relative',
  },
  container: {
    flex: 1,
  },
  contentContainer: {
    padding: 16,
    paddingBottom: 80,
  },
  stickyFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderTopWidth: 1,
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 50,
  },
  stickyFooterLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  stickyFooterRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  exportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  exportBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
});
