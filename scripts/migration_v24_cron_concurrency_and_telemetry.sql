-- ==============================================================================
-- MIGRATION v24: CRON AUTH FIX, RPC ROW LOCKS, TELEMETRY & REWORK HARDENING
-- ==============================================================================
-- Targets:
--   1. Allow pg_cron (auth.uid() IS NULL, session_user IN postgres/supabase_admin)
--      to run reconcile_daily_vehicles without weakening client auth/branch checks;
--      deduplicate pg_cron jobs so only orugodawatta_sec5 runs automatically for now.
--   2. Add FOR UPDATE row locks + idempotency/finished guards to start_stage_work,
--      transfer_vehicle_zone, and finish_vehicle_job.
--   3. Reset bay vehicle_tasks row on Pass 2+ rework re-entry (preserving Pass 1's
--      stage_logs.work_completed_at timestamp).
--   4. Upgrade toggle_task_completion to accept p_completed_by & p_occurred_at
--      for accurate offline sync replay.
--   5. Persist gross_tat_seconds / net_tat_seconds / assigned_advisor fallback on
--      finish_vehicle_job, and deduct scheduled breaks in get_service_report_data
--      bay_stats to match client telemetry & the report Policy Footnote.
--   6. Drop unused legacy complete_vehicle_inspection(uuid).
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. RECONCILE_DAILY_VEHICLES: Trusted pg_cron Support + Strict Client Auth
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reconcile_daily_vehicles(
  p_branch_id character varying DEFAULT 'orugodawatta_sec5'::character varying
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_effective_branch VARCHAR(50);
  v_completed_count INT := 0;
  v_deleted_count INT := 0;
  v_today_start TIMESTAMPTZ := (DATE_TRUNC('day', NOW() AT TIME ZONE 'Asia/Colombo') AT TIME ZONE 'Asia/Colombo');
BEGIN
  IF auth.uid() IS NOT NULL THEN
    v_effective_branch := public.assert_branch_access(p_branch_id);
  ELSIF session_user IN ('postgres', 'supabase_admin')
     OR COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb->>'role' = 'service_role' THEN
    -- Trusted backend / pg_cron / service_role invocation; pass NULL to reconcile all branches
    v_effective_branch := p_branch_id;
  ELSE
    RAISE EXCEPTION 'Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  WITH completed_inspection AS (
    UPDATE public.vehicles
    SET current_zone = 'completed',
        is_finished = TRUE,
        completed_at = NOW(),
        effective_completed_at = COALESCE(effective_completed_at, NOW()),
        status = 'finished',
        is_paused = FALSE,
        paused_at = NULL,
        updated_at = NOW()
    WHERE is_finished = FALSE
      AND current_zone = 'inspection'
      AND (v_effective_branch IS NULL OR branch_id = v_effective_branch)
      AND COALESCE(intake_at, created_at) < v_today_start
    RETURNING id
  )
  SELECT COUNT(*) INTO v_completed_count FROM completed_inspection;

  UPDATE public.stage_logs
  SET exited_at = NOW(),
      duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT),
      idle_seconds = 0,
      is_dispatched = TRUE
  WHERE vehicle_id IN (
    SELECT id FROM public.vehicles
    WHERE is_finished = TRUE
      AND current_zone = 'completed'
      AND (v_effective_branch IS NULL OR branch_id = v_effective_branch)
      AND COALESCE(intake_at, created_at) < v_today_start
  ) AND exited_at IS NULL;

  WITH deleted_bay AS (
    DELETE FROM public.vehicles
    WHERE is_finished = FALSE
      AND current_zone != 'inspection'
      AND (v_effective_branch IS NULL OR branch_id = v_effective_branch)
      AND is_paused = FALSE
      AND status != 'on_hold'
      AND has_additional_repairs = FALSE
      AND COALESCE(intake_at, created_at) < v_today_start
    RETURNING id
  )
  SELECT COUNT(*) INTO v_deleted_count FROM deleted_bay;

  RETURN jsonb_build_object(
    'completed_count', v_completed_count,
    'deleted_count', v_deleted_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_daily_vehicles(character varying) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_daily_vehicles(character varying) TO authenticated;

-- Deduplicate pg_cron jobs cleanly: drop legacy un-namespaced `SELECT reconcile_daily_vehicles()`
-- while retaining the explicit `orugodawatta_sec5` job (others can be scheduled later or via NULL).
DO $$
DECLARE
  v_dup RECORD;
  v_sec5_count INT := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    FOR v_dup IN
      SELECT jobid FROM cron.job
      WHERE command ~* '^\s*SELECT\s+reconcile_daily_vehicles\(\)\s*;?\s*$'
    LOOP
      PERFORM cron.unschedule(v_dup.jobid);
    END LOOP;

    SELECT COUNT(*) INTO v_sec5_count
    FROM cron.job
    WHERE command ILIKE '%reconcile_daily_vehicles%orugodawatta_sec5%';

    IF v_sec5_count = 0 THEN
      PERFORM cron.schedule(
        'reconcile_daily_sec5',
        '0 0 * * *',
        'SELECT public.reconcile_daily_vehicles(''orugodawatta_sec5'');'
      );
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. START_STAGE_WORK: Row Lock & Finished Guard
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.start_stage_work(
  p_vehicle_id uuid,
  p_tech_name character varying DEFAULT NULL::character varying,
  p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_branch_id VARCHAR(50);
  v_is_finished BOOLEAN;
  v_log_id UUID;
  v_entered TIMESTAMPTZ;
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
  v_idle INT;
BEGIN
  SELECT branch_id, is_finished
  INTO v_branch_id, v_is_finished
  FROM public.vehicles
  WHERE id = p_vehicle_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  IF v_is_finished THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle job is already finished');
  END IF;

  SELECT id, entered_at INTO v_log_id, v_entered
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_log_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'No active stage log found');
  END IF;

  v_now := GREATEST(v_now, v_entered);
  v_idle := GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_entered))::INT);

  UPDATE public.stage_logs
  SET work_started_at = v_now,
      idle_seconds = v_idle
  WHERE id = v_log_id AND work_started_at IS NULL;

  IF p_tech_name IS NOT NULL AND TRIM(p_tech_name) != '' THEN
    UPDATE public.vehicles
    SET assigned_tech = p_tech_name
    WHERE id = p_vehicle_id;
  END IF;

  RETURN jsonb_build_object('success', true, 'log_id', v_log_id, 'idle_seconds', v_idle);
END;
$function$;

REVOKE ALL ON FUNCTION public.start_stage_work(uuid, character varying, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_stage_work(uuid, character varying, timestamp with time zone) TO authenticated;

-- ------------------------------------------------------------------------------
-- 3. TOGGLE_TASK_COMPLETION: Timestamp, Actor & All-Bay-Tasks Completion Guard
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.toggle_task_completion(uuid, boolean);

CREATE OR REPLACE FUNCTION public.toggle_task_completion(
  p_task_id uuid,
  p_is_completed boolean,
  p_completed_by character varying DEFAULT NULL::character varying,
  p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_vehicle_id UUID;
  v_branch_id VARCHAR(50);
  v_is_finished BOOLEAN;
  v_task_type VARCHAR(50);
  v_target_zone bay_zone;
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
  v_remaining_required INT := 0;
BEGIN
  SELECT vt.vehicle_id, v.branch_id, v.is_finished
  INTO v_vehicle_id, v_branch_id, v_is_finished
  FROM public.vehicle_tasks vt
  JOIN public.vehicles v ON v.id = vt.vehicle_id
  WHERE vt.id = p_task_id
  FOR UPDATE OF v;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Task not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  IF v_is_finished THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle job is already finished');
  END IF;

  UPDATE public.vehicle_tasks
  SET is_completed = p_is_completed,
      completed_at = CASE WHEN p_is_completed THEN v_now ELSE NULL END,
      completed_by = CASE
        WHEN p_is_completed THEN COALESCE(NULLIF(TRIM(p_completed_by), ''), completed_by, 'Technician')
        ELSE NULL
      END
  WHERE id = p_task_id
  RETURNING task_type INTO v_task_type;

  v_target_zone := CASE
    WHEN v_task_type = 'general_service' THEN 'workshop'::bay_zone
    WHEN v_task_type = 'wheel_alignment' THEN 'alignment'::bay_zone
    WHEN v_task_type = 'hoist_service' THEN 'hoist'::bay_zone
    ELSE NULL
  END;

  IF v_target_zone IS NOT NULL THEN
    IF p_is_completed THEN
      SELECT COUNT(*) INTO v_remaining_required
      FROM public.vehicle_tasks
      WHERE vehicle_id = v_vehicle_id
        AND task_type = v_task_type::task_type
        AND is_required = TRUE
        AND is_completed = FALSE;

      IF v_remaining_required = 0 THEN
        UPDATE public.stage_logs
        SET work_completed_at = GREATEST(v_now, entered_at)
        WHERE vehicle_id = v_vehicle_id
          AND to_zone = v_target_zone
          AND exited_at IS NULL;
      END IF;
    ELSE
      UPDATE public.stage_logs
      SET work_completed_at = NULL
      WHERE vehicle_id = v_vehicle_id
        AND to_zone = v_target_zone
        AND exited_at IS NULL;
    END IF;
  END IF;

  RETURN jsonb_build_object('success', true, 'completed_at', CASE WHEN p_is_completed THEN v_now ELSE NULL END);
END;
$function$;

REVOKE ALL ON FUNCTION public.toggle_task_completion(uuid, boolean, character varying, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.toggle_task_completion(uuid, boolean, character varying, timestamp with time zone) TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. TRANSFER_VEHICLE_ZONE: Row Lock, Idempotency & Pass 2 Rework Task Reset
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transfer_vehicle_zone(
  p_vehicle_id uuid,
  p_to_zone character varying,
  p_moved_by character varying DEFAULT 'Staff'::character varying,
  p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_old_zone VARCHAR(50);
  v_branch_id VARCHAR(50);
  v_has_repairs BOOLEAN;
  v_is_paused BOOLEAN;
  v_is_finished BOOLEAN;
  v_old_log_id UUID;
  v_old_entered TIMESTAMPTZ;
  v_old_started TIMESTAMPTZ;
  v_old_completed TIMESTAMPTZ;
  v_duration INT;
  v_idle INT;
  v_active INT;
  v_break INT;
  v_next_visit INT;
  v_rework_task_type VARCHAR(50);
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
BEGIN
  SELECT current_zone, branch_id, has_additional_repairs, COALESCE(is_paused, FALSE), is_finished
  INTO v_old_zone, v_branch_id, v_has_repairs, v_is_paused, v_is_finished
  FROM public.vehicles
  WHERE id = p_vehicle_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  IF v_is_finished THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle job is already finished');
  END IF;

  IF v_old_zone = p_to_zone THEN
    RETURN jsonb_build_object('success', true, 'new_zone', p_to_zone, 'already_in_zone', true);
  END IF;

  SELECT id, entered_at, work_started_at, work_completed_at
  INTO v_old_log_id, v_old_entered, v_old_started, v_old_completed
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_old_log_id IS NOT NULL THEN
    v_now := GREATEST(v_now, v_old_entered);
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
        work_completed_at = CASE
          WHEN v_old_zone IN ('waiting', 'inspection') THEN work_completed_at
          ELSE COALESCE(work_completed_at, v_now)
        END,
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
    vehicle_id, branch_id, from_zone, to_zone, visit_number,
    entered_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, is_dispatched
  ) VALUES (
    p_vehicle_id, v_branch_id, v_old_zone::bay_zone, p_to_zone::bay_zone, v_next_visit,
    v_now, 0, 0, 0,
    COALESCE(p_moved_by, 'Staff'), FALSE
  );

  -- On Pass 2+ rework re-entry into a working bay, reset that bay's task state for the new pass.
  -- Pass 1 completion timing remains preserved on Pass 1's closed stage_logs.work_completed_at.
  IF v_next_visit > 1 AND p_to_zone IN ('workshop', 'hoist', 'alignment') THEN
    v_rework_task_type := CASE
      WHEN p_to_zone = 'workshop' THEN 'general_service'
      WHEN p_to_zone = 'hoist' THEN 'hoist_service'
      WHEN p_to_zone = 'alignment' THEN 'wheel_alignment'
      ELSE NULL
    END;
    IF v_rework_task_type IS NOT NULL THEN
      UPDATE public.vehicle_tasks
      SET is_completed = FALSE,
          completed_at = NULL,
          completed_by = NULL
      WHERE vehicle_id = p_vehicle_id
        AND task_type = v_rework_task_type::task_type;
    END IF;
  END IF;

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
$function$;

REVOKE ALL ON FUNCTION public.transfer_vehicle_zone(uuid, character varying, character varying, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_vehicle_zone(uuid, character varying, character varying, timestamp with time zone) TO authenticated;

-- ------------------------------------------------------------------------------
-- 5. FINISH_VEHICLE_JOB: Row Lock, Idempotency & Persistent Gross/Net TAT
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finish_vehicle_job(
  p_vehicle_id uuid,
  p_advisor_name character varying DEFAULT 'Service Advisor'::character varying,
  p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_branch_id VARCHAR(50);
  v_current_zone VARCHAR(50);
  v_is_finished BOOLEAN;
  v_completed_at TIMESTAMPTZ;
  v_intake_at TIMESTAMPTZ;
  v_paused_seconds INT;
  v_old_log_id UUID;
  v_old_entered TIMESTAMPTZ;
  v_old_started TIMESTAMPTZ;
  v_old_completed TIMESTAMPTZ;
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
  v_duration INT;
  v_idle INT;
  v_active INT;
  v_break INT;
  v_total_break INT;
  v_gross_tat INT;
  v_net_tat INT;
BEGIN
  SELECT branch_id, current_zone::text, is_finished, completed_at,
         COALESCE(intake_at, created_at), COALESCE(paused_seconds, 0)
  INTO v_branch_id, v_current_zone, v_is_finished, v_completed_at, v_intake_at, v_paused_seconds
  FROM public.vehicles
  WHERE id = p_vehicle_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  IF v_is_finished THEN
    RETURN jsonb_build_object('success', true, 'already_finished', true, 'completed_at', v_completed_at);
  END IF;

  SELECT id, entered_at, work_started_at, work_completed_at
  INTO v_old_log_id, v_old_entered, v_old_started, v_old_completed
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_old_log_id IS NOT NULL THEN
    v_now := GREATEST(v_now, v_old_entered);
    v_duration := GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_old_entered))::INT);
    v_break := public.calculate_break_overlap_seconds(v_old_entered, v_now);

    IF v_current_zone IN ('waiting', 'inspection') THEN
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
        duration_seconds = v_duration,
        idle_seconds = v_idle,
        active_seconds = v_active,
        break_seconds = v_break,
        is_dispatched = TRUE
    WHERE id = v_old_log_id;
  END IF;

  v_gross_tat := GREATEST(0, EXTRACT(EPOCH FROM (v_now - COALESCE(v_intake_at, v_now)))::INT);
  v_total_break := public.calculate_break_overlap_seconds(COALESCE(v_intake_at, v_now), v_now);
  v_net_tat := GREATEST(0, v_gross_tat - v_total_break - COALESCE(v_paused_seconds, 0));

  UPDATE public.vehicles
  SET current_zone = 'completed',
      is_finished = TRUE,
      completed_at = v_now,
      effective_completed_at = COALESCE(effective_completed_at, v_now),
      gross_tat_seconds = v_gross_tat,
      net_tat_seconds = v_net_tat,
      total_break_seconds = v_total_break,
      assigned_advisor = COALESCE(NULLIF(TRIM(assigned_advisor), ''), NULLIF(TRIM(p_advisor_name), '')),
      status = 'finished',
      is_paused = FALSE,
      paused_at = NULL,
      updated_at = v_now
  WHERE id = p_vehicle_id;

  RETURN jsonb_build_object('success', true, 'completed_at', v_now);
END;
$function$;

REVOKE ALL ON FUNCTION public.finish_vehicle_job(uuid, character varying, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finish_vehicle_job(uuid, character varying, timestamp with time zone) TO authenticated;

-- ------------------------------------------------------------------------------
-- 6. GET_SERVICE_REPORT_DATA: Break-Deducted Bay Averages & Net TAT Fallback
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_service_report_data(
  p_start_date timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_end_date timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_branch_id character varying DEFAULT NULL::character varying,
  p_status text DEFAULT 'all'::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
DECLARE
  v_effective_branch VARCHAR(50);
  v_summary JSONB;
  v_workshop_bay JSONB;
  v_alignment_bay JSONB;
  v_hoist_bay JSONB;
  v_records JSONB;
BEGIN
  v_effective_branch := public.assert_branch_access(p_branch_id);

  CREATE TEMP TABLE temp_filtered_vehicles ON COMMIT DROP AS
  SELECT
    v.id, v.vehicle_no, v.status, v.current_zone, v.is_finished,
    v.is_paused, v.paused_at, COALESCE(v.paused_seconds, 0) AS paused_seconds,
    v.pause_reason, v.is_booking, v.has_additional_repairs,
    v.is_urgent, v.urgent_note, v.technician_name, v.assigned_tech, v.remarks,
    v.intake_at, v.created_at,
    COALESCE(v.effective_completed_at, v.completed_at) AS effective_completed_at,
    v.gross_tat_seconds, v.net_tat_seconds, v.total_break_seconds,
    v.assigned_advisor, v.vehicle_type
  FROM public.vehicles v
  WHERE (v_effective_branch IS NULL OR v.branch_id = v_effective_branch)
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

  -- Deduct scheduled breaks from bay stage & active sums to match Policy Footnote
  WITH bay_stats AS (
    SELECT
      sl.to_zone,
      COUNT(DISTINCT sl.vehicle_id)::INT AS vehicle_count,
      COALESCE(SUM(
        CASE
          WHEN sl.work_started_at IS NOT NULL THEN GREATEST(
            0,
            sl.active_seconds - public.calculate_break_overlap_seconds(
              sl.work_started_at,
              COALESCE(sl.work_completed_at, sl.exited_at)
            )
          )
          ELSE sl.active_seconds
        END
      ), 0)::INT AS total_active_sec,
      COALESCE(SUM(sl.idle_seconds), 0)::INT AS total_idle_sec,
      COALESCE(SUM(
        GREATEST(
          0,
          sl.duration_seconds - COALESCE(
            NULLIF(sl.break_seconds, 0),
            public.calculate_break_overlap_seconds(sl.entered_at, sl.exited_at)
          )
        )
      ), 0)::INT AS total_stage_sec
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
      'net_tat_seconds', COALESCE(
        NULLIF(fv.net_tat_seconds, 0),
        GREATEST(
          0,
          COALESCE(
            NULLIF(fv.gross_tat_seconds, 0),
            GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(fv.effective_completed_at, NOW()) - COALESCE(fv.intake_at, fv.created_at)))::INT)
          ) - COALESCE(
            NULLIF(vba.total_stage_breaks_sec, 0),
            CASE
              WHEN fv.total_break_seconds > 0 THEN fv.total_break_seconds
              ELSE public.calculate_break_overlap_seconds(COALESCE(fv.intake_at, fv.created_at), COALESCE(fv.effective_completed_at, NOW()))
            END,
            0
          ) - COALESCE(fv.paused_seconds, 0)
        )
      ),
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

REVOKE ALL ON FUNCTION public.get_service_report_data(timestamp with time zone, timestamp with time zone, character varying, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_service_report_data(timestamp with time zone, timestamp with time zone, character varying, text) TO authenticated;

-- ------------------------------------------------------------------------------
-- 7. CLEANUP UNUSED LEGACY FUNCTION
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.complete_vehicle_inspection(uuid);
