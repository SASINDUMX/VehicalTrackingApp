import { describe, expect, it } from 'vitest';
import {
  computeVehicleTimersMap,
  filterReadyInspectionVehicles,
  getEffectiveTechnicianName,
  getStageTiming,
  getVehicleEffectiveEndDate,
} from '../utils/vehicleUtils';
import { computeVehicleTimelineStages } from '../utils/timelineUtils';
import { Vehicle } from '../types/vehicle';

const baseVehicle = (): Vehicle => ({
  id: 'veh-1',
  vehicle_no: 'CAB-1234',
  current_zone: 'workshop',
  assigned_tech: 'Workshop Bay',
  technician_name: null,
  remarks: 'Oil change',
  intake_at: '2026-11-28T03:30:00.000Z', // 09:00 SLST
  created_at: '2026-11-28T03:30:00.000Z',
  completed_at: null,
  effective_completed_at: null,
  is_finished: false,
  status: 'active',
  is_urgent: false,
  urgent_note: null,
  is_paused: false,
  paused_at: null,
  paused_seconds: 0,
  tasks: [
    {
      id: 't1',
      vehicle_id: 'veh-1',
      task_name: 'General Service',
      task_type: 'general_service',
      is_required: true,
      is_completed: false,
    },
    {
      id: 't2',
      vehicle_id: 'veh-1',
      task_name: 'Wheel Alignment',
      task_type: 'wheel_alignment',
      is_required: true,
      is_completed: false,
    },
  ],
  stage_logs: [],
});

describe('vehicleUtils & timelineUtils', () => {
  it('suppresses station placeholder technician names cleanly', () => {
    const v = baseVehicle();
    expect(getEffectiveTechnicianName(v)).toBeNull();
    v.technician_name = 'Nimal';
    expect(getEffectiveTechnicianName(v)).toBe('Nimal');
  });

  it('prefers effective_completed_at or latest inspection log on multi-pass rework', () => {
    const v = baseVehicle();
    v.stage_logs = [
      {
        id: 'l1',
        vehicle_id: 'veh-1',
        from_zone: null,
        to_zone: 'workshop',
        entered_at: '2026-11-28T03:30:00.000Z',
        exited_at: '2026-11-28T03:45:00.000Z',
        duration_seconds: 900,
        work_started_at: '2026-11-28T03:35:00.000Z',
        idle_seconds: 300,
      },
      {
        id: 'l2',
        vehicle_id: 'veh-1',
        from_zone: 'workshop',
        to_zone: 'inspection',
        entered_at: '2026-11-28T03:45:00.000Z',
        exited_at: '2026-11-28T03:50:00.000Z',
        duration_seconds: 300,
        work_started_at: null,
        idle_seconds: 0,
      },
      {
        id: 'l3',
        vehicle_id: 'veh-1',
        from_zone: 'inspection',
        to_zone: 'inspection',
        entered_at: '2026-11-28T04:10:00.000Z',
        exited_at: null,
        duration_seconds: 0,
        work_started_at: null,
        idle_seconds: 0,
      },
    ];
    expect(getVehicleEffectiveEndDate(v)?.toISOString()).toBe('2026-11-28T04:10:00.000Z');
    v.effective_completed_at = '2026-11-28T04:15:00.000Z';
    expect(getVehicleEffectiveEndDate(v)?.toISOString()).toBe('2026-11-28T04:15:00.000Z');
  });

  it('ignores out-of-window completedAt timestamps when computing stage timing', () => {
    // 05:10-05:20 UTC = 10:40-10:50 SLST (outside break windows)
    const timing = getStageTiming(
      '2026-11-28T05:10:00.000Z',
      '2026-11-28T05:12:00.000Z',
      '2026-11-28T05:20:00.000Z',
      120,
      undefined,
      // Pass 1 completion before Pass 2 started must be ignored
      '2026-11-28T03:40:00.000Z'
    );
    expect(timing.idleSeconds).toBe(120);
    expect(timing.activeSeconds).toBe(480);
  });

  it('does not leak Pass 1 completion timestamp onto Pass 2 IDLE stage in timeline', () => {
    const v = baseVehicle();
    v.current_zone = 'workshop';
    v.tasks[0].is_completed = true;
    v.tasks[0].completed_at = '2026-11-28T03:40:00.000Z';
    v.stage_logs = [
      {
        id: 'l1',
        vehicle_id: 'veh-1',
        from_zone: null,
        to_zone: 'workshop',
        visit_number: 1,
        entered_at: '2026-11-28T03:30:00.000Z',
        work_started_at: '2026-11-28T03:32:00.000Z',
        exited_at: '2026-11-28T03:41:00.000Z',
        duration_seconds: 660,
        idle_seconds: 180,
      },
      {
        id: 'l2',
        vehicle_id: 'veh-1',
        from_zone: 'workshop',
        to_zone: 'alignment',
        visit_number: 1,
        entered_at: '2026-11-28T03:41:00.000Z',
        work_started_at: '2026-11-28T03:42:00.000Z',
        exited_at: '2026-11-28T03:50:00.000Z',
        duration_seconds: 540,
        idle_seconds: 60,
      },
      {
        id: 'l3',
        vehicle_id: 'veh-1',
        from_zone: 'alignment',
        to_zone: 'workshop',
        visit_number: 2,
        entered_at: '2026-11-28T03:50:00.000Z',
        work_started_at: null,
        exited_at: null,
        duration_seconds: 0,
        idle_seconds: 0,
      },
    ];

    const stages = computeVehicleTimelineStages(
      v,
      [
        { zone: 'waiting', name: 'Waiting Area', icon: null, color: '#64748b' },
        { zone: 'workshop', name: 'Workshop Bay', icon: null, color: '#0284c7' },
        { zone: 'alignment', name: 'Wheel Alignment Bay', icon: null, color: '#10b981' },
        { zone: 'hoist', name: 'Hoist Service Bay', icon: null, color: '#f59e0b' },
        { zone: 'inspection', name: 'Inspection', icon: null, color: '#22c55e' },
      ],
      '0m 10s'
    );

    const pass1 = stages.find(s => s.id === 'l1');
    const pass2 = stages.find(s => s.id === 'l3');
    expect(pass1?.status).toBe('completed');
    expect(pass1?.workCompletedAt).toBe('2026-11-28T03:40:00.000Z');
    expect(pass2?.stageDef.name).toBe('Workshop Bay (Pass 2)');
    expect(pass2?.status).toBe('idle');
    expect(pass2?.workCompletedAt).toBeNull();
  });

  it('keeps un-reconciled inspection vehicles visible in Ready regardless of midnight rollover', () => {
    const preMidnightVehicle: Vehicle = {
      ...baseVehicle(),
      id: 'veh-midnight',
      vehicle_no: 'QA-2301',
      current_zone: 'inspection',
      is_finished: false,
      has_additional_repairs: false,
      intake_at: '2026-11-29T18:01:00.000Z', // 23:31 SLST prior day
    };
    const repairInspectionVehicle: Vehicle = {
      ...baseVehicle(),
      id: 'veh-rep',
      vehicle_no: 'REP-100',
      current_zone: 'inspection',
      is_finished: false,
      has_additional_repairs: true,
    };
    const finishedVehicle: Vehicle = {
      ...baseVehicle(),
      id: 'veh-done',
      vehicle_no: 'DONE-1',
      current_zone: 'completed',
      is_finished: true,
    };

    const generalReady = filterReadyInspectionVehicles(
      [preMidnightVehicle, repairInspectionVehicle, finishedVehicle],
      '',
      'general'
    );
    expect(generalReady.map(v => v.vehicle_no)).toEqual(['QA-2301']);

    const repairReady = filterReadyInspectionVehicles(
      [preMidnightVehicle, repairInspectionVehicle, finishedVehicle],
      'REP',
      'repairs'
    );
    expect(repairReady.map(v => v.vehicle_no)).toEqual(['REP-100']);
  });

  it('deducts shift breaks from queueInSeconds so idle + active never exceed totalStageSeconds', () => {
    // 09:30 SLST (04:00Z) -> work started 10:05 SLST (04:35Z) spans Morning Tea (09:45-10:00 SLST = 15m)
    // exited 10:15 SLST (04:45Z) -> gross 45m, net stage 30m, queueIn 20m, active 10m
    const res = getStageTiming(
      '2026-11-28T04:00:00.000Z',
      '2026-11-28T04:35:00.000Z',
      '2026-11-28T04:45:00.000Z'
    );
    expect(res.breakSeconds).toBe(900);
    expect(res.totalStageSeconds).toBe(1800);
    expect(res.queueInSeconds).toBe(1200);
    expect(res.activeSeconds).toBe(600);
    expect(res.idleSeconds + res.activeSeconds).toBeLessThanOrEqual(res.totalStageSeconds);
  });

  it('ignores stale Pass 1 task completion on Pass 2 rework and freezes paused timers', () => {
    const pass2Vehicle: Vehicle = {
      ...baseVehicle(),
      id: 'veh-p2',
      current_zone: 'workshop',
      tasks: [
        {
          id: 't1',
          vehicle_id: 'veh-p2',
          task_name: 'General Service',
          task_type: 'general_service',
          is_required: true,
          is_completed: true,
          completed_at: '2026-11-28T03:40:00.000Z', // Pass 1 completion before Pass 2 entry
        },
      ],
      stage_logs: [
        {
          id: 'l2',
          vehicle_id: 'veh-p2',
          from_zone: 'alignment',
          to_zone: 'workshop',
          visit_number: 2,
          entered_at: '2026-11-28T03:50:00.000Z',
          work_started_at: '2026-11-28T03:52:00.000Z',
          exited_at: null,
          duration_seconds: 0,
          idle_seconds: 120,
        },
      ],
    };

    const pausedVehicle: Vehicle = {
      ...pass2Vehicle,
      id: 'veh-paused',
      is_paused: true,
      paused_at: '2026-11-28T03:53:00.000Z',
    };

    const now = new Date('2026-11-28T03:55:00.000Z'); // 09:25 SLST (outside breaks)
    const map = computeVehicleTimersMap([pass2Vehicle, pausedVehicle], now);
    expect(map['veh-p2']).toBe('3m 00s'); // counts from Pass 2 work_started_at (03:52 -> 03:55), NOT Pass 1 completed_at (03:40)
    expect(map['veh-paused']).toBe('⏸ HOLD · 1m 00s'); // frozen at paused_at (03:53 - 03:52)
  });
});
