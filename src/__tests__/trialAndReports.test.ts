import { describe, expect, it } from 'vitest';
import { calculateTrialInfo } from '../utils/trialUtils';
import { getSriLankaMonthsAgoDateString } from '../utils/workshopHoursUtils';
import {
  calculateReportKPIs,
  computeStreamSummaryKPIs,
  exportServiceLogsToCSV,
  exportServiceLogsToPDF,
  filterVehiclesForReport,
  getVehicleEffectiveCompletion,
  ReportKPIs,
  ServerReportRecord,
} from '../utils/reportExportUtils';
import { Vehicle } from '../types/vehicle';

describe('trialUtils', () => {
  it('returns permanent license when neither branch nor profile is a trial', () => {
    const info = calculateTrialInfo({ id: 'sec5', is_trial: false }, { is_trial: false });
    expect(info.isTrial).toBe(false);
    expect(info.isExpired).toBe(false);
    expect(info.daysRemaining).toBe(Infinity);
  });

  it('prioritizes expired branch trial over profile status', () => {
    const past = new Date(Date.now() - 86400_000).toISOString();
    const info = calculateTrialInfo(
      { id: 'kandy', is_trial: true, trial_expires_at: past },
      { is_trial: false }
    );
    expect(info.isTrial).toBe(true);
    expect(info.isExpired).toBe(true);
    expect(info.daysRemaining).toBe(0);
  });
});

describe('reportExportUtils', () => {
  it('recomputes stream summary counts cleanly', () => {
    const records: ServerReportRecord[] = [
      {
        id: '1',
        vehicle_no: 'CAB-1111',
        status: 'active',
        current_zone: 'workshop',
        is_finished: false,
        is_effective_done: false,
        is_on_hold: false,
        is_booking: true,
        has_additional_repairs: false,
        technician_name: null,
        assigned_tech: 'Workshop Bay',
        remarks: '=SUM(A1:A2)',
        intake_at: '2026-11-28T04:00:00Z',
        created_at: '2026-11-28T04:00:00Z',
        effective_completed_at: null,
        gross_tat_seconds: 100,
        net_tat_seconds: 0,
        total_break_seconds: 0,
        total_idle_sec: 100,
        total_active_sec: 0,
        waiting_duration: 0,
        workshop_idle: 100,
        workshop_active: 0,
        workshop_break: 0,
        alignment_idle: 0,
        alignment_active: 0,
        alignment_break: 0,
        hoist_idle: 0,
        hoist_active: 0,
        hoist_break: 0,
        completed_tasks_str: 'None',
      },
    ];
    const baseKpis: ReportKPIs = calculateReportKPIs([]);
    const kpis = computeStreamSummaryKPIs(records, baseKpis);
    expect(kpis.totalVehicles).toBe(1);
    expect(kpis.inProgressCount).toBe(1);
    expect(kpis.completedCount).toBe(0);
    expect(kpis.bookingCount).toBe(1);
    expect(() => exportServiceLogsToCSV(records, 'Today', kpis, 'general')).not.toThrow();
    expect(exportServiceLogsToPDF(records, kpis, 'Today', 'general')).toBe(false);
  });

  it('does not treat reworked vehicle with stale Pass 1 inspection log as DONE', () => {
    const reworked: Vehicle = {
      id: 'v-rework',
      vehicle_no: 'RW-1001',
      current_zone: 'workshop',
      assigned_tech: 'Tech',
      remarks: '',
      intake_at: '2026-11-28T03:30:00Z',
      created_at: '2026-11-28T03:30:00Z',
      completed_at: null,
      effective_completed_at: null,
      is_finished: false,
      tasks: [],
      stage_logs: [
        {
          id: 'l-insp',
          vehicle_id: 'v-rework',
          from_zone: 'workshop',
          to_zone: 'inspection',
          entered_at: '2026-11-28T04:00:00Z',
          exited_at: '2026-11-28T04:05:00Z',
          duration_seconds: 300,
          idle_seconds: 0,
        },
        {
          id: 'l-ws-2',
          vehicle_id: 'v-rework',
          from_zone: 'inspection',
          to_zone: 'workshop',
          entered_at: '2026-11-28T04:05:00Z',
          exited_at: null,
          duration_seconds: 0,
          idle_seconds: 0,
        },
      ],
    };

    expect(getVehicleEffectiveCompletion(reworked)).toEqual({
      isEffectiveDone: false,
      effectiveCompletionDate: null,
    });
  });

  it('supports custom end-date-only filtering and timezone-safe 3-month SLST arithmetic', () => {
    const vEarly: Vehicle = {
      id: 'v1',
      vehicle_no: 'EA-100',
      current_zone: 'workshop',
      assigned_tech: 'Tech',
      remarks: '',
      intake_at: '2026-11-10T04:00:00Z',
      created_at: '2026-11-10T04:00:00Z',
      is_finished: false,
      tasks: [],
      stage_logs: [],
    };
    const vLate: Vehicle = {
      ...vEarly,
      id: 'v2',
      vehicle_no: 'LA-200',
      intake_at: '2026-11-29T04:00:00Z',
      created_at: '2026-11-29T04:00:00Z',
    };

    const filtered = filterVehiclesForReport([vEarly, vLate], 'custom', 'all', {
      start: '',
      end: '2026-11-15',
    });
    expect(filtered.map(v => v.id)).toEqual(['v1']);
    expect(getSriLankaMonthsAgoDateString(3, new Date('2026-11-30T00:30:00+05:30'))).toBe('2026-08-30');
  });
});
