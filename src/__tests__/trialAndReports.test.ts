import { describe, expect, it } from 'vitest';
import { calculateTrialInfo } from '../utils/trialUtils';
import {
  calculateReportKPIs,
  computeStreamSummaryKPIs,
  exportServiceLogsToCSV,
  exportServiceLogsToPDF,
  ReportKPIs,
  ServerReportRecord,
} from '../utils/reportExportUtils';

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
});
