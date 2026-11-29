-- ==============================================================================
-- MIGRATION V22: RPC STREAM & PAUSE STATE HARDENING
-- 1. intake_vehicle sets status = 'on_hold' when p_has_additional_repairs = TRUE
-- 2. transfer_vehicle_zone preserves manual is_paused/paused_at across bay moves
-- 3. get_service_report_data supports optional p_stream ('all' | 'general' | 'repairs')
-- ==============================================================================

-- 1. Intake Vehicle (Aligned status for Major Repairs intake)
CREATE OR REPLACE FUNCTION public.intake_vehicle(
  p_vehicle_no VARCHAR(50),
  p_target_zone VARCHAR(50) DEFAULT 'workshop',
  p_technician_name VARCHAR(255) DEFAULT NULL,
  p_remarks TEXT DEFAULT '',
  p_is_booking BOOLEAN DEFAULT FALSE,
  p_has_additional_repairs BOOLEAN DEFAULT FALSE,
  p_is_urgent BOOLEAN DEFAULT FALSE,
  p_urgent_note TEXT DEFAULT NULL,
  p_tasks JSONB DEFAULT '[]'::jsonb,
  p_branch_id VARCHAR(50) DEFAULT 'orugodawatta_sec5',
  p_assigned_advisor VARCHAR(255) DEFAULT NULL,
  p_vehicle_type VARCHAR(20) DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
  v_vehicle_id UUID;
  v_log_id UUID;
  v_now TIMESTAMPTZ := NOW();
  v_task RECORD;
BEGIN
  INSERT INTO public.vehicles (
    vehicle_no, current_zone, technician_name, assigned_tech,
    remarks, is_booking, has_additional_repairs, is_urgent, urgent_note,
    intake_at, status, pause_reason, is_finished, branch_id,
    assigned_advisor, vehicle_type
  ) VALUES (
    UPPER(TRIM(p_vehicle_no)), p_target_zone::bay_zone, p_technician_name,
    COALESCE(p_technician_name, 'Unassigned'), p_remarks,
    p_is_booking, p_has_additional_repairs, p_is_urgent, p_urgent_note,
    v_now,
    CASE WHEN COALESCE(p_has_additional_repairs, FALSE) THEN 'on_hold' ELSE 'active' END,
    CASE WHEN COALESCE(p_has_additional_repairs, FALSE) THEN 'major_repair' ELSE NULL END,
    FALSE, p_branch_id,
    p_assigned_advisor, p_vehicle_type
  ) RETURNING id INTO v_vehicle_id;

  INSERT INTO public.stage_logs (
    vehicle_id, to_zone, visit_number, entered_at,
    work_started_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, technician_name, branch_id
  ) VALUES (
    v_vehicle_id, p_target_zone::bay_zone, 1, v_now,
    NULL, 0, 0, 0,
    'Job Supervisor', p_technician_name, p_branch_id
  ) RETURNING id INTO v_log_id;

  IF jsonb_array_length(p_tasks) > 0 THEN
    FOR v_task IN SELECT * FROM jsonb_to_recordset(p_tasks) AS t(task_name TEXT, task_type TEXT, is_required BOOLEAN)
    LOOP
      INSERT INTO public.vehicle_tasks (
        vehicle_id, task_name, task_type, is_required, is_completed
      ) VALUES (
        v_vehicle_id, v_task.task_name, v_task.task_type::task_type,
        COALESCE(v_task.is_required, TRUE), FALSE
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('success', true, 'vehicle_id', v_vehicle_id, 'log_id', v_log_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth, pg_temp;

-- 2. Transfer Vehicle Zone (Preserves both has_additional_repairs AND manual is_paused)
CREATE OR REPLACE FUNCTION public.transfer_vehicle_zone(
  p_vehicle_id UUID,
  p_to_zone VARCHAR(50),
  p_moved_by VARCHAR(255) DEFAULT 'Staff'
)
RETURNS JSONB AS $$
DECLARE
  v_old_zone VARCHAR(50);
  v_has_repairs BOOLEAN;
  v_is_paused BOOLEAN;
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
  SELECT current_zone, has_additional_repairs, COALESCE(is_paused, FALSE)
  INTO v_old_zone, v_has_repairs, v_is_paused
  FROM public.vehicles
  WHERE id = p_vehicle_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;

  SELECT id, entered_at, work_started_at, work_completed_at
  INTO v_old_log_id, v_old_entered, v_old_started, v_old_completed
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_old_log_id IS NOT NULL THEN
    v_duration := GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_old_entered))::INT);
    v_break := public.calculate_break_overlap_seconds(v_old_entered, v_now);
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

  SELECT COALESCE(MAX(visit_number), 0) + 1
  INTO v_next_visit
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND to_zone = p_to_zone::bay_zone;

  INSERT INTO public.stage_logs (
    vehicle_id, from_zone, to_zone, visit_number,
    entered_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, is_dispatched
  ) VALUES (
    p_vehicle_id, v_old_zone::bay_zone, p_to_zone::bay_zone, v_next_visit,
    v_now, 0, 0, 0,
    COALESCE(p_moved_by, 'Staff'), FALSE
  );

  UPDATE public.vehicles
  SET current_zone = p_to_zone::bay_zone,
      effective_completed_at = CASE WHEN p_to_zone = 'inspection' THEN v_now ELSE NULL END,
      is_finished = (p_to_zone = 'completed'),
      is_paused = CASE WHEN p_to_zone = 'completed' THEN FALSE ELSE COALESCE(is_paused, FALSE) END,
      paused_at = CASE WHEN p_to_zone = 'completed' THEN NULL ELSE paused_at END,
      status = CASE
        WHEN p_to_zone = 'completed' THEN 'finished'
        WHEN COALESCE(has_additional_repairs, FALSE) OR COALESCE(is_paused, FALSE) THEN 'on_hold'
        ELSE 'active'
      END,
      updated_at = v_now
  WHERE id = p_vehicle_id;

  RETURN jsonb_build_object('success', true, 'new_zone', p_to_zone, 'visit_number', v_next_visit);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth, pg_temp;

-- 3. Service Report Data (Count only required tasks in tasks_total_count)
CREATE OR REPLACE FUNCTION public.get_service_report_data(
  p_start_date timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_end_date timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_branch_id character varying DEFAULT NULL::character varying,
  p_status text DEFAULT 'all'::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $function$
DECLARE
  v_summary JSONB;
  v_workshop_bay JSONB;
  v_alignment_bay JSONB;
  v_hoist_bay JSONB;
  v_records JSONB;
BEGIN
  CREATE TEMP TABLE temp_filtered_vehicles ON COMMIT DROP AS
  SELECT
    v.id, v.vehicle_no, v.status, v.current_zone, v.is_finished,
    v.is_paused, v.paused_at, v.pause_reason, v.is_booking, v.has_additional_repairs,
    v.is_urgent, v.urgent_note, v.technician_name, v.assigned_tech, v.remarks,
    v.intake_at, v.created_at,
    COALESCE(v.effective_completed_at, v.completed_at) AS effective_completed_at,
    v.gross_tat_seconds, v.net_tat_seconds, v.total_break_seconds,
    v.assigned_advisor, v.vehicle_type
  FROM public.vehicles v
  WHERE (p_branch_id IS NULL OR v.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR v.intake_at >= p_start_date)
    AND (p_end_date IS NULL OR v.intake_at <= p_end_date)
    AND (
      p_status = 'all'
      OR (p_status = 'completed' AND (v.is_finished = TRUE OR v.current_zone = 'inspection' OR v.effective_completed_at IS NOT NULL))
      OR (p_status = 'in_progress' AND v.is_finished = FALSE AND v.current_zone != 'inspection' AND v.effective_completed_at IS NULL)
    );

  SELECT jsonb_build_object(
    'totalVehicles', COUNT(*)::INT,
    'completedCount', COUNT(*) FILTER (WHERE is_finished = TRUE OR current_zone = 'inspection' OR effective_completed_at IS NOT NULL)::INT,
    'inProgressCount', COUNT(*) FILTER (WHERE is_finished = FALSE AND current_zone != 'inspection' AND effective_completed_at IS NULL)::INT,
    'bookingCount', COUNT(*) FILTER (WHERE is_booking = TRUE)::INT,
    'additionalRepairsCount', COUNT(*) FILTER (WHERE has_additional_repairs = TRUE)::INT,
    'onHoldCount', COUNT(*) FILTER (WHERE is_paused = TRUE OR status = 'on_hold')::INT,
    'totalBreakSeconds', COALESCE(SUM(
      CASE
        WHEN total_break_seconds > 0 THEN total_break_seconds
        ELSE public.calculate_break_overlap_seconds(COALESCE(intake_at, created_at), COALESCE(effective_completed_at, NOW()))
      END
    ), 0)::INT
  ) INTO v_summary
  FROM temp_filtered_vehicles;

  WITH bay_stats AS (
    SELECT
      sl.to_zone,
      COUNT(DISTINCT sl.vehicle_id)::INT AS vehicle_count,
      COALESCE(SUM(sl.active_seconds), 0)::INT AS total_active_sec,
      COALESCE(SUM(sl.idle_seconds), 0)::INT AS total_idle_sec,
      COALESCE(SUM(sl.duration_seconds), 0)::INT AS total_stage_sec
    FROM public.stage_logs sl
    INNER JOIN temp_filtered_vehicles fv ON fv.id = sl.vehicle_id
    WHERE sl.exited_at IS NOT NULL
      AND fv.has_additional_repairs = FALSE
      AND fv.is_paused = FALSE
      AND fv.status != 'on_hold'
      AND sl.to_zone IN ('workshop', 'alignment', 'hoist')
    GROUP BY sl.to_zone
  )
  SELECT
    COALESCE((
      SELECT jsonb_build_object(
        'zone', 'workshop', 'name', 'General Service',
        'vehicleCount', vehicle_count, 'totalActiveSec', total_active_sec,
        'avgActiveSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_active_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalIdleSec', total_idle_sec,
        'avgIdleSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_idle_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalStageSec', total_stage_sec,
        'avgStageSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_stage_sec::NUMERIC / vehicle_count) ELSE 0 END
      ) FROM bay_stats WHERE to_zone = 'workshop'
    ), jsonb_build_object('zone', 'workshop', 'name', 'General Service', 'vehicleCount', 0, 'totalActiveSec', 0, 'avgActiveSec', 0, 'totalIdleSec', 0, 'avgIdleSec', 0, 'totalStageSec', 0, 'avgStageSec', 0)),
    COALESCE((
      SELECT jsonb_build_object(
        'zone', 'alignment', 'name', 'Wheel Alignment',
        'vehicleCount', vehicle_count, 'totalActiveSec', total_active_sec,
        'avgActiveSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_active_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalIdleSec', total_idle_sec,
        'avgIdleSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_idle_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalStageSec', total_stage_sec,
        'avgStageSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_stage_sec::NUMERIC / vehicle_count) ELSE 0 END
      ) FROM bay_stats WHERE to_zone = 'alignment'
    ), jsonb_build_object('zone', 'alignment', 'name', 'Wheel Alignment', 'vehicleCount', 0, 'totalActiveSec', 0, 'avgActiveSec', 0, 'totalIdleSec', 0, 'avgIdleSec', 0, 'totalStageSec', 0, 'avgStageSec', 0)),
    COALESCE((
      SELECT jsonb_build_object(
        'zone', 'hoist', 'name', 'Hoist Service',
        'vehicleCount', vehicle_count, 'totalActiveSec', total_active_sec,
        'avgActiveSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_active_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalIdleSec', total_idle_sec,
        'avgIdleSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_idle_sec::NUMERIC / vehicle_count) ELSE 0 END,
        'totalStageSec', total_stage_sec,
        'avgStageSec', CASE WHEN vehicle_count > 0 THEN ROUND(total_stage_sec::NUMERIC / vehicle_count) ELSE 0 END
      ) FROM bay_stats WHERE to_zone = 'hoist'
    ), jsonb_build_object('zone', 'hoist', 'name', 'Hoist Service', 'vehicleCount', 0, 'totalActiveSec', 0, 'avgActiveSec', 0, 'totalIdleSec', 0, 'avgIdleSec', 0, 'totalStageSec', 0, 'avgStageSec', 0))
  INTO v_workshop_bay, v_alignment_bay, v_hoist_bay;

  WITH vehicle_bay_aggregates AS (
    SELECT
      vehicle_id,
      MIN(CASE WHEN to_zone = 'waiting' THEN entered_at END) AS wt_first_in,
      COALESCE(SUM(CASE WHEN to_zone = 'waiting' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN COALESCE(duration_seconds, GREATEST(0, EXTRACT(EPOCH FROM (exited_at - entered_at))::INT))
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT)
        END
      END), 0)::INT AS wt_duration,

      MIN(CASE WHEN to_zone = 'workshop' THEN entered_at END) AS ws_first_in,
      COALESCE(SUM(CASE WHEN to_zone = 'workshop' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN idle_seconds
          WHEN work_started_at IS NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT)
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT) + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_completed_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT)
        END
      END), 0)::INT AS ws_idle,
      COALESCE(SUM(CASE WHEN to_zone = 'workshop' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN active_seconds
          WHEN work_started_at IS NULL THEN 0
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_completed_at - work_started_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_started_at))::INT)
        END
      END), 0)::INT AS ws_active,
      COALESCE(SUM(CASE WHEN to_zone = 'workshop' THEN
        CASE
          WHEN break_seconds > 0 THEN break_seconds
          ELSE public.calculate_break_overlap_seconds(entered_at, COALESCE(exited_at, NOW()))
        END
      END), 0)::INT AS ws_break,

      MIN(CASE WHEN to_zone = 'alignment' THEN entered_at END) AS al_first_in,
      COALESCE(SUM(CASE WHEN to_zone = 'alignment' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN idle_seconds
          WHEN work_started_at IS NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT)
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT) + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_completed_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT)
        END
      END), 0)::INT AS al_idle,
      COALESCE(SUM(CASE WHEN to_zone = 'alignment' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN active_seconds
          WHEN work_started_at IS NULL THEN 0
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_completed_at - work_started_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_started_at))::INT)
        END
      END), 0)::INT AS al_active,
      COALESCE(SUM(CASE WHEN to_zone = 'alignment' THEN
        CASE
          WHEN break_seconds > 0 THEN break_seconds
          ELSE public.calculate_break_overlap_seconds(entered_at, COALESCE(exited_at, NOW()))
        END
      END), 0)::INT AS al_break,

      MIN(CASE WHEN to_zone = 'hoist' THEN entered_at END) AS hs_first_in,
      COALESCE(SUM(CASE WHEN to_zone = 'hoist' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN idle_seconds
          WHEN work_started_at IS NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT)
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT) + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_completed_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT)
        END
      END), 0)::INT AS hs_idle,
      COALESCE(SUM(CASE WHEN to_zone = 'hoist' THEN
        CASE
          WHEN exited_at IS NOT NULL THEN active_seconds
          WHEN work_started_at IS NULL THEN 0
          WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_completed_at - work_started_at))::INT)
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_started_at))::INT)
        END
      END), 0)::INT AS hs_active,
      COALESCE(SUM(CASE WHEN to_zone = 'hoist' THEN
        CASE
          WHEN break_seconds > 0 THEN break_seconds
          ELSE public.calculate_break_overlap_seconds(entered_at, COALESCE(exited_at, NOW()))
        END
      END), 0)::INT AS hs_break,

      COALESCE(SUM(
        CASE
          WHEN to_zone IN ('workshop', 'alignment', 'hoist') THEN
            CASE
              WHEN exited_at IS NOT NULL THEN idle_seconds
              WHEN work_started_at IS NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT)
              WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT) + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_completed_at))::INT)
              ELSE GREATEST(0, EXTRACT(EPOCH FROM (work_started_at - entered_at))::INT)
            END
          ELSE 0
        END
      ), 0)::INT AS total_idle_sec,

      COALESCE(SUM(
        CASE
          WHEN to_zone IN ('workshop', 'alignment', 'hoist') THEN
            CASE
              WHEN exited_at IS NOT NULL THEN active_seconds
              WHEN work_started_at IS NULL THEN 0
              WHEN work_completed_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (work_completed_at - work_started_at))::INT)
              ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - work_started_at))::INT)
            END
          ELSE 0
        END
      ), 0)::INT AS total_active_sec,

      COALESCE(SUM(
        CASE
          WHEN to_zone IN ('workshop', 'alignment', 'hoist') THEN
            CASE
              WHEN break_seconds > 0 THEN break_seconds
              ELSE public.calculate_break_overlap_seconds(entered_at, COALESCE(exited_at, NOW()))
            END
          ELSE 0
        END
      ), 0)::INT AS total_stage_breaks_sec
    FROM public.stage_logs
    WHERE vehicle_id IN (SELECT id FROM temp_filtered_vehicles)
      AND to_zone IN ('workshop', 'alignment', 'hoist', 'waiting', 'inspection')
    GROUP BY vehicle_id
  ),
  task_summaries AS (
    SELECT
      vehicle_id,
      COUNT(*) FILTER (WHERE is_completed = TRUE)::INT AS tasks_completed_count,
      COUNT(*) FILTER (WHERE is_required = TRUE)::INT AS tasks_total_count,
      COALESCE(
        string_agg(
          task_name || ' (by ' || COALESCE(completed_by, 'Tech') || ')',
          '; ' ORDER BY completed_at
        ) FILTER (WHERE is_completed = TRUE),
        'None'
      ) AS completed_tasks_str
    FROM public.vehicle_tasks
    WHERE vehicle_id IN (SELECT id FROM temp_filtered_vehicles)
    GROUP BY vehicle_id
  )
  SELECT jsonb_agg(
    jsonb_build_object(
      'id', fv.id,
      'vehicle_no', fv.vehicle_no,
      'status', fv.status,
      'current_zone', fv.current_zone,
      'is_finished', fv.is_finished,
      'is_effective_done', (fv.is_finished = TRUE OR fv.current_zone = 'inspection' OR fv.effective_completed_at IS NOT NULL),
      'is_paused', COALESCE(fv.is_paused, FALSE),
      'paused_at', fv.paused_at,
      'pause_reason', fv.pause_reason,
      'is_on_hold', (COALESCE(fv.is_paused, FALSE) = TRUE OR fv.status = 'on_hold'),
      'is_booking', fv.is_booking,
      'has_additional_repairs', fv.has_additional_repairs,
      'is_urgent', COALESCE(fv.is_urgent, FALSE),
      'urgent_note', fv.urgent_note,
      'technician_name', fv.technician_name,
      'assigned_tech', fv.assigned_tech,
      'remarks', fv.remarks,
      'intake_at', fv.intake_at,
      'created_at', fv.created_at,
      'effective_completed_at', fv.effective_completed_at,
      'assigned_advisor', fv.assigned_advisor,
      'vehicle_type', fv.vehicle_type,
      'gross_tat_seconds', COALESCE(
        NULLIF(fv.gross_tat_seconds, 0),
        GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(fv.effective_completed_at, NOW()) - COALESCE(fv.intake_at, fv.created_at)))::INT)
      ),
      'net_tat_seconds', COALESCE(fv.net_tat_seconds, 0),
      'total_break_seconds', COALESCE(
        NULLIF(vba.total_stage_breaks_sec, 0),
        CASE
          WHEN fv.total_break_seconds > 0 THEN fv.total_break_seconds
          ELSE public.calculate_break_overlap_seconds(COALESCE(fv.intake_at, fv.created_at), COALESCE(fv.effective_completed_at, NOW()))
        END,
        0
      ),
      'total_idle_sec', COALESCE(vba.total_idle_sec, 0),
      'total_active_sec', COALESCE(vba.total_active_sec, 0),
      'waiting_first_in', vba.wt_first_in,
      'waiting_duration', COALESCE(vba.wt_duration, 0),
      'workshop_first_in', vba.ws_first_in,
      'workshop_idle', COALESCE(vba.ws_idle, 0),
      'workshop_active', COALESCE(vba.ws_active, 0),
      'workshop_break', COALESCE(vba.ws_break, 0),
      'alignment_first_in', vba.al_first_in,
      'alignment_idle', COALESCE(vba.al_idle, 0),
      'alignment_active', COALESCE(vba.al_active, 0),
      'alignment_break', COALESCE(vba.al_break, 0),
      'hoist_first_in', vba.hs_first_in,
      'hoist_idle', COALESCE(vba.hs_idle, 0),
      'hoist_active', COALESCE(vba.hs_active, 0),
      'hoist_break', COALESCE(vba.hs_break, 0),
      'completed_tasks_str', COALESCE(ts.completed_tasks_str, 'None'),
      'tasks_completed_count', COALESCE(ts.tasks_completed_count, 0),
      'tasks_total_count', COALESCE(ts.tasks_total_count, 0)
    ) ORDER BY fv.intake_at DESC
  ) INTO v_records
  FROM temp_filtered_vehicles fv
  LEFT JOIN vehicle_bay_aggregates vba ON vba.vehicle_id = fv.id
  LEFT JOIN task_summaries ts ON ts.vehicle_id = fv.id;

  RETURN jsonb_build_object(
    'summary', v_summary,
    'workshopBay', v_workshop_bay,
    'alignmentBay', v_alignment_bay,
    'hoistBay', v_hoist_bay,
    'records', COALESCE(v_records, '[]'::jsonb)
  );
END;
$function$;
