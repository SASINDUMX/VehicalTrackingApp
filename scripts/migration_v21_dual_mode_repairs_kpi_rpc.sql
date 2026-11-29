-- ==============================================================================
-- MIGRATION V21: DUAL-MODE WORKSHOP FLOOR & TELEMETRY HARDENING
-- Preserves repair state on bay transfers and strictly isolates One-Day KPIs
-- Apply in Supabase SQL Editor: https://supabase.com/dashboard/project/eeoyfrhmgarocecphcky/sql
-- ==============================================================================

-- 1. Transfer Vehicle Zone RPC (Hardened: Preserves Repair State & Hold Status)
CREATE OR REPLACE FUNCTION public.transfer_vehicle_zone(
  p_vehicle_id UUID,
  p_to_zone VARCHAR(50),
  p_moved_by VARCHAR(255) DEFAULT 'Staff'
)
RETURNS JSONB AS $$
DECLARE
  v_old_zone VARCHAR(50);
  v_has_repairs BOOLEAN;
  v_old_log_id UUID;
  v_old_entered TIMESTAMPTZ;
  v_old_started TIMESTAMPTZ;
  v_old_completed TIMESTAMPTZ;
  v_duration INT;
  v_idle INT;
  v_active INT;
  v_break INT;
  v_next_visit INT;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  SELECT current_zone, has_additional_repairs INTO v_old_zone, v_has_repairs
  FROM public.vehicles
  WHERE id = p_vehicle_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;

  -- Close active stage log
  SELECT id, entered_at, work_started_at, work_completed_at
  INTO v_old_log_id, v_old_entered, v_old_started, v_old_completed
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_old_log_id IS NOT NULL THEN
    v_duration := GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_old_entered))::INT);
    v_break := public.calculate_break_overlap_seconds(v_old_entered, v_now);
    -- If transferring out of waiting yard or inspection area, bay idle/active is strictly 0
    IF v_old_zone IN ('waiting', 'inspection') THEN
      v_idle := 0;
      v_active := 0;
    ELSIF v_old_started IS NOT NULL THEN
      IF v_old_completed IS NOT NULL THEN
        v_active := GREATEST(0, EXTRACT(EPOCH FROM (v_old_completed - v_old_started))::INT);
        v_idle := GREATEST(0, v_duration - v_active);
      ELSE
        v_idle := GREATEST(0, EXTRACT(EPOCH FROM (v_old_started - v_old_entered))::INT);
        v_active := GREATEST(0, v_duration - v_idle);
      END IF;
    ELSE
      v_idle := v_duration;
      v_active := 0;
    END IF;

    UPDATE public.stage_logs
    SET exited_at = v_now,
        work_completed_at = COALESCE(work_completed_at, v_now),
        duration_seconds = v_duration,
        idle_seconds = v_idle,
        active_seconds = v_active,
        break_seconds = v_break,
        is_dispatched = TRUE
    WHERE id = v_old_log_id;
  END IF;

  -- Count past visits to target zone
  SELECT COALESCE(MAX(visit_number), 0) + 1
  INTO v_next_visit
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND to_zone = p_to_zone::bay_zone;

  -- Insert new stage log
  INSERT INTO public.stage_logs (
    vehicle_id, from_zone, to_zone, visit_number,
    entered_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, is_dispatched
  ) VALUES (
    p_vehicle_id, v_old_zone::bay_zone, p_to_zone::bay_zone, v_next_visit,
    v_now, 0, 0, 0,
    COALESCE(p_moved_by, 'Staff'), FALSE
  );

  -- Update vehicle record with inspection invalidation logic while preserving repair stream
  UPDATE public.vehicles
  SET current_zone = p_to_zone::bay_zone,
      effective_completed_at = CASE WHEN p_to_zone = 'inspection' THEN v_now ELSE NULL END,
      is_finished = (p_to_zone = 'completed'),
      status = CASE 
        WHEN p_to_zone = 'completed' THEN 'finished'
        WHEN COALESCE(has_additional_repairs, false) THEN 'on_hold' 
        ELSE 'active' 
      END,
      updated_at = v_now
  WHERE id = p_vehicle_id;

  RETURN jsonb_build_object('success', true, 'new_zone', p_to_zone, 'visit_number', v_next_visit);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Workshop Performance KPIs RPC (Strict One-Day Benchmark Isolation)
CREATE OR REPLACE FUNCTION public.get_workshop_performance_kpis(
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_branch_id VARCHAR(50) DEFAULT NULL,
  p_status TEXT DEFAULT 'all'
)
RETURNS JSONB AS $$
DECLARE
  v_total_vehicles INT := 0;
  v_completed_count INT := 0;
  v_in_progress_count INT := 0;
  v_booking_count INT := 0;
  v_additional_repairs_count INT := 0;
  v_total_break_sec INT := 0;
  v_workshop_json JSONB;
  v_alignment_json JSONB;
  v_hoist_json JSONB;
BEGIN
  -- Total, completed, in-progress counts
  SELECT 
    COUNT(*),
    COUNT(*) FILTER (WHERE is_finished = TRUE OR current_zone = 'inspection' OR effective_completed_at IS NOT NULL),
    COUNT(*) FILTER (WHERE is_finished = FALSE AND current_zone != 'inspection' AND effective_completed_at IS NULL),
    COUNT(*) FILTER (WHERE is_booking = TRUE),
    COUNT(*) FILTER (WHERE has_additional_repairs = TRUE),
    COALESCE(SUM(
      CASE 
        WHEN total_break_seconds > 0 THEN total_break_seconds
        ELSE public.calculate_break_overlap_seconds(COALESCE(intake_at, created_at), COALESCE(effective_completed_at, completed_at, NOW()))
      END
    ), 0)
  INTO 
    v_total_vehicles, v_completed_count, v_in_progress_count,
    v_booking_count, v_additional_repairs_count, v_total_break_sec
  FROM public.vehicles
  WHERE (p_branch_id IS NULL OR branch_id = p_branch_id)
    AND (p_start_date IS NULL OR intake_at >= p_start_date)
    AND (p_end_date IS NULL OR intake_at <= p_end_date)
    AND (
      p_status = 'all'
      OR (p_status = 'completed' AND (is_finished = TRUE OR current_zone = 'inspection' OR effective_completed_at IS NOT NULL))
      OR (p_status = 'in_progress' AND is_finished = FALSE AND current_zone != 'inspection' AND effective_completed_at IS NULL)
    );

  -- Bay Velocities strictly EXCLUDE vehicles with additional repairs or on hold
  SELECT jsonb_build_object(
    'zone', 'workshop',
    'name', 'General Service',
    'vehicleCount', COUNT(DISTINCT l.vehicle_id),
    'totalActiveSec', COALESCE(SUM(l.active_seconds), 0),
    'avgActiveSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.active_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalIdleSec', COALESCE(SUM(l.idle_seconds), 0),
    'avgIdleSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.idle_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalStageSec', COALESCE(SUM(l.duration_seconds), 0),
    'avgStageSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.duration_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END
  ) INTO v_workshop_json
  FROM public.stage_logs l
  JOIN public.vehicles v ON v.id = l.vehicle_id
  WHERE l.to_zone = 'workshop'
    AND l.is_dispatched = TRUE
    AND v.has_additional_repairs = FALSE
    AND v.is_paused = FALSE
    AND v.status != 'on_hold'
    AND (p_branch_id IS NULL OR v.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR v.intake_at >= p_start_date)
    AND (p_end_date IS NULL OR v.intake_at <= p_end_date);

  SELECT jsonb_build_object(
    'zone', 'alignment',
    'name', 'Wheel Alignment',
    'vehicleCount', COUNT(DISTINCT l.vehicle_id),
    'totalActiveSec', COALESCE(SUM(l.active_seconds), 0),
    'avgActiveSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.active_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalIdleSec', COALESCE(SUM(l.idle_seconds), 0),
    'avgIdleSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.idle_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalStageSec', COALESCE(SUM(l.duration_seconds), 0),
    'avgStageSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.duration_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END
  ) INTO v_alignment_json
  FROM public.stage_logs l
  JOIN public.vehicles v ON v.id = l.vehicle_id
  WHERE l.to_zone = 'alignment'
    AND l.is_dispatched = TRUE
    AND v.has_additional_repairs = FALSE
    AND v.is_paused = FALSE
    AND v.status != 'on_hold'
    AND (p_branch_id IS NULL OR v.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR v.intake_at >= p_start_date)
    AND (p_end_date IS NULL OR v.intake_at <= p_end_date);

  SELECT jsonb_build_object(
    'zone', 'hoist',
    'name', 'Hoist Service',
    'vehicleCount', COUNT(DISTINCT l.vehicle_id),
    'totalActiveSec', COALESCE(SUM(l.active_seconds), 0),
    'avgActiveSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.active_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalIdleSec', COALESCE(SUM(l.idle_seconds), 0),
    'avgIdleSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.idle_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END,
    'totalStageSec', COALESCE(SUM(l.duration_seconds), 0),
    'avgStageSec', CASE WHEN COUNT(DISTINCT l.vehicle_id) > 0 THEN ROUND(COALESCE(SUM(l.duration_seconds), 0) / COUNT(DISTINCT l.vehicle_id)) ELSE 0 END
  ) INTO v_hoist_json
  FROM public.stage_logs l
  JOIN public.vehicles v ON v.id = l.vehicle_id
  WHERE l.to_zone = 'hoist'
    AND l.is_dispatched = TRUE
    AND v.has_additional_repairs = FALSE
    AND v.is_paused = FALSE
    AND v.status != 'on_hold'
    AND (p_branch_id IS NULL OR v.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR v.intake_at >= p_start_date)
    AND (p_end_date IS NULL OR v.intake_at <= p_end_date);

  RETURN jsonb_build_object(
    'totalVehicles', v_total_vehicles,
    'completedCount', v_completed_count,
    'inProgressCount', v_in_progress_count,
    'bookingCount', v_booking_count,
    'additionalRepairsCount', v_additional_repairs_count,
    'totalBreakSeconds', v_total_break_sec,
    'workshopBay', v_workshop_json,
    'alignmentBay', v_alignment_json,
    'hoistBay', v_hoist_json
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
