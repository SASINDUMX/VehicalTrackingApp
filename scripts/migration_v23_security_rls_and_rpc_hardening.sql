-- ==============================================================================
-- MIGRATION V23: SECURITY, RLS ISOLATION & RPC HARDENING
-- Target: Apply and verify on Test DB (esuuivijcwizemrwqvgf) before Production.
--
-- What this migration fixes:
--   1. Drops legacy permissive RLS policies (*_read_all, *_write_all, auth.uid() IS NULL).
--   2. Enforces authenticated-only, branch-isolated RLS on vehicles, stage_logs,
--      vehicle_tasks, user_profiles, workplaces, and audit_logs.
--   3. Blocks non-super_admin users from escalating role, branch_id, section,
--      is_trial, trial_expires_at, or max_parallel_sessions on user_profiles.
--   4. Drops public.admin_reset_user_password(text, text) and legacy 10-arg
--      public.intake_vehicle overload.
--   5. Sets immutable search_path = public, auth, pg_temp on all public functions,
--      revokes EXECUTE from PUBLIC/anon, and enforces caller authorization inside
--      all SECURITY DEFINER RPCs.
--   6. Backfills NULL stage_logs.branch_id / vehicle_tasks.branch_id, adds branch_id
--      population triggers, and supports optional p_occurred_at on offline-queued RPCs.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. CENTRALIZED RBAC HELPERS (Pinned search_path)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles
    WHERE id = auth.uid()
      AND role = 'super_admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.get_current_user_branch()
RETURNS VARCHAR(50)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT branch_id
  FROM public.user_profiles
  WHERE id = auth.uid()
  LIMIT 1;
$$;

-- Helper: asserts caller is authenticated AND authorized for target branch
CREATE OR REPLACE FUNCTION public.assert_branch_access(p_branch_id VARCHAR(50))
RETURNS VARCHAR(50)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_user_branch VARCHAR(50);
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF public.is_super_admin() THEN
    RETURN p_branch_id;
  END IF;

  v_user_branch := public.get_current_user_branch();
  IF v_user_branch IS NULL THEN
    RAISE EXCEPTION 'User profile or branch assignment not found.'
      USING ERRCODE = '42501';
  END IF;

  IF p_branch_id IS NOT NULL AND p_branch_id <> v_user_branch THEN
    RAISE EXCEPTION 'Access Denied: Cross-branch access to % is forbidden.', p_branch_id
      USING ERRCODE = '42501';
  END IF;

  RETURN v_user_branch;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. REMOVE DANGEROUS & DUPLICATE LEGACY FUNCTIONS
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_reset_user_password(text, text);

-- Legacy 10-arg intake_vehicle overload (superseded by 12-arg signature)
DROP FUNCTION IF EXISTS public.intake_vehicle(
  character varying, character varying, character varying, text,
  boolean, boolean, boolean, text, jsonb, character varying
);

-- Legacy overloaded signatures that will gain optional p_occurred_at parameter
DROP FUNCTION IF EXISTS public.start_stage_work(uuid, character varying);
DROP FUNCTION IF EXISTS public.transfer_vehicle_zone(uuid, character varying, character varying);
DROP FUNCTION IF EXISTS public.finish_vehicle_job(uuid, character varying);

-- ------------------------------------------------------------------------------
-- 3. BACKFILL & AUTO-POPULATE branch_id ON CHILD TELEMETRY TABLES
-- ------------------------------------------------------------------------------
UPDATE public.stage_logs sl
SET branch_id = v.branch_id
FROM public.vehicles v
WHERE sl.vehicle_id = v.id
  AND sl.branch_id IS NULL
  AND v.branch_id IS NOT NULL;

UPDATE public.vehicle_tasks vt
SET branch_id = v.branch_id
FROM public.vehicles v
WHERE vt.vehicle_id = v.id
  AND vt.branch_id IS NULL
  AND v.branch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.set_child_vehicle_branch_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  IF NEW.branch_id IS NULL AND NEW.vehicle_id IS NOT NULL THEN
    SELECT branch_id INTO NEW.branch_id
    FROM public.vehicles
    WHERE id = NEW.vehicle_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_stage_log_branch_id ON public.stage_logs;
CREATE TRIGGER trg_set_stage_log_branch_id
  BEFORE INSERT ON public.stage_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.set_child_vehicle_branch_id();

DROP TRIGGER IF EXISTS trg_set_vehicle_task_branch_id ON public.vehicle_tasks;
CREATE TRIGGER trg_set_vehicle_task_branch_id
  BEFORE INSERT ON public.vehicle_tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.set_child_vehicle_branch_id();

-- ------------------------------------------------------------------------------
-- 4. PREVENT SELF-SERVICE PRIVILEGE ESCALATION ON user_profiles
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_privileged_profile_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  -- Trusted backend / SQL Editor / migration execution (no end-user JWT)
  IF auth.uid() IS NULL OR current_setting('role', true) IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF NOT public.is_super_admin() THEN
    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
       OR NEW.section IS DISTINCT FROM OLD.section
       OR NEW.is_trial IS DISTINCT FROM OLD.is_trial
       OR NEW.trial_expires_at IS DISTINCT FROM OLD.trial_expires_at
       OR NEW.max_parallel_sessions IS DISTINCT FROM OLD.max_parallel_sessions THEN
      RAISE EXCEPTION 'Access Denied: Privileged user profile attributes can only be updated by an administrator.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_privileged_profile_escalation ON public.user_profiles;
CREATE TRIGGER trg_prevent_privileged_profile_escalation
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_privileged_profile_escalation();

-- ------------------------------------------------------------------------------
-- 5. HARDEN ALL ROW-LEVEL SECURITY (RLS) POLICIES (No anon/public leaks)
-- ------------------------------------------------------------------------------

-- 5A. workplaces
ALTER TABLE public.workplaces ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "workplaces_read_all" ON public.workplaces;
DROP POLICY IF EXISTS "workplaces_select_all" ON public.workplaces;
DROP POLICY IF EXISTS "workplaces_authenticated_read" ON public.workplaces;
CREATE POLICY "workplaces_authenticated_read" ON public.workplaces
  FOR SELECT
  TO authenticated
  USING (TRUE);

-- 5B. user_profiles
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow profile insertion on sign up" ON public.user_profiles;
DROP POLICY IF EXISTS "Users can read all profiles" ON public.user_profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.user_profiles;
DROP POLICY IF EXISTS "user_profiles_branch_read" ON public.user_profiles;
DROP POLICY IF EXISTS "user_profiles_read_all" ON public.user_profiles;
DROP POLICY IF EXISTS "user_profiles_update_own" ON public.user_profiles;
DROP POLICY IF EXISTS "user_profiles_select_self_or_admin" ON public.user_profiles;
DROP POLICY IF EXISTS "user_profiles_update_self_or_admin" ON public.user_profiles;

CREATE POLICY "user_profiles_select_self_or_admin" ON public.user_profiles
  FOR SELECT
  TO authenticated
  USING (id = auth.uid() OR public.is_super_admin());

CREATE POLICY "user_profiles_update_self_or_admin" ON public.user_profiles
  FOR UPDATE
  TO authenticated
  USING (id = auth.uid() OR public.is_super_admin())
  WITH CHECK (id = auth.uid() OR public.is_super_admin());

-- 5C. vehicles
ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "vehicles_read_all" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_write_all" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_branch_isolation" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_branch_isolation_select" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_branch_isolation_insert" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_branch_isolation_update" ON public.vehicles;
DROP POLICY IF EXISTS "vehicles_branch_isolation_delete" ON public.vehicles;

CREATE POLICY "vehicles_branch_isolation_select" ON public.vehicles
  FOR SELECT
  TO authenticated
  USING (
    public.is_super_admin()
    OR (branch_id)::text = (public.get_current_user_branch())::text
  );

CREATE POLICY "vehicles_branch_isolation_insert" ON public.vehicles
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_super_admin()
    OR (branch_id)::text = (public.get_current_user_branch())::text
  );

CREATE POLICY "vehicles_branch_isolation_update" ON public.vehicles
  FOR UPDATE
  TO authenticated
  USING (
    public.is_super_admin()
    OR (branch_id)::text = (public.get_current_user_branch())::text
  )
  WITH CHECK (
    public.is_super_admin()
    OR (branch_id)::text = (public.get_current_user_branch())::text
  );

CREATE POLICY "vehicles_branch_isolation_delete" ON public.vehicles
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid()
        AND up.role IN ('super_admin', 'service_executive', 'agm', 'job_controller')
        AND (
          up.role = 'super_admin'
          OR (up.branch_id)::text = (vehicles.branch_id)::text
        )
    )
  );

-- 5D. stage_logs
ALTER TABLE public.stage_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "stage_logs_read_all" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_write_all" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_branch_isolation" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_branch_isolation_select" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_branch_isolation_insert" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_branch_isolation_update" ON public.stage_logs;
DROP POLICY IF EXISTS "stage_logs_branch_isolation_delete" ON public.stage_logs;

CREATE POLICY "stage_logs_branch_isolation_select" ON public.stage_logs
  FOR SELECT
  TO authenticated
  USING (
    public.is_super_admin()
    OR COALESCE(
      (stage_logs.branch_id)::text,
      (SELECT (v.branch_id)::text FROM public.vehicles v WHERE v.id = stage_logs.vehicle_id)
    ) = (public.get_current_user_branch())::text
  );

CREATE POLICY "stage_logs_branch_isolation_insert" ON public.stage_logs
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_super_admin()
    OR COALESCE(
      (stage_logs.branch_id)::text,
      (SELECT (v.branch_id)::text FROM public.vehicles v WHERE v.id = stage_logs.vehicle_id)
    ) = (public.get_current_user_branch())::text
  );

CREATE POLICY "stage_logs_branch_isolation_update" ON public.stage_logs
  FOR UPDATE
  TO authenticated
  USING (
    public.is_super_admin()
    OR COALESCE(
      (stage_logs.branch_id)::text,
      (SELECT (v.branch_id)::text FROM public.vehicles v WHERE v.id = stage_logs.vehicle_id)
    ) = (public.get_current_user_branch())::text
  )
  WITH CHECK (
    public.is_super_admin()
    OR COALESCE(
      (stage_logs.branch_id)::text,
      (SELECT (v.branch_id)::text FROM public.vehicles v WHERE v.id = stage_logs.vehicle_id)
    ) = (public.get_current_user_branch())::text
  );

CREATE POLICY "stage_logs_branch_isolation_delete" ON public.stage_logs
  FOR DELETE
  TO authenticated
  USING (
    public.is_super_admin()
    OR COALESCE(
      (stage_logs.branch_id)::text,
      (SELECT (v.branch_id)::text FROM public.vehicles v WHERE v.id = stage_logs.vehicle_id)
    ) = (public.get_current_user_branch())::text
  );

-- 5E. vehicle_tasks
ALTER TABLE public.vehicle_tasks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "vehicle_tasks_read_all" ON public.vehicle_tasks;
DROP POLICY IF EXISTS "vehicle_tasks_write_all" ON public.vehicle_tasks;
DROP POLICY IF EXISTS "vehicle_tasks_branch_isolation_select" ON public.vehicle_tasks;
DROP POLICY IF EXISTS "vehicle_tasks_branch_isolation_insert" ON public.vehicle_tasks;
DROP POLICY IF EXISTS "vehicle_tasks_branch_isolation_update" ON public.vehicle_tasks;
DROP POLICY IF EXISTS "vehicle_tasks_branch_isolation_delete" ON public.vehicle_tasks;

CREATE POLICY "vehicle_tasks_branch_isolation_select" ON public.vehicle_tasks
  FOR SELECT
  TO authenticated
  USING (
    public.is_super_admin()
    OR EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.id = vehicle_tasks.vehicle_id
        AND (v.branch_id)::text = (public.get_current_user_branch())::text
    )
  );

CREATE POLICY "vehicle_tasks_branch_isolation_insert" ON public.vehicle_tasks
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_super_admin()
    OR EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.id = vehicle_tasks.vehicle_id
        AND (v.branch_id)::text = (public.get_current_user_branch())::text
    )
  );

CREATE POLICY "vehicle_tasks_branch_isolation_update" ON public.vehicle_tasks
  FOR UPDATE
  TO authenticated
  USING (
    public.is_super_admin()
    OR EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.id = vehicle_tasks.vehicle_id
        AND (v.branch_id)::text = (public.get_current_user_branch())::text
    )
  )
  WITH CHECK (
    public.is_super_admin()
    OR EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.id = vehicle_tasks.vehicle_id
        AND (v.branch_id)::text = (public.get_current_user_branch())::text
    )
  );

CREATE POLICY "vehicle_tasks_branch_isolation_delete" ON public.vehicle_tasks
  FOR DELETE
  TO authenticated
  USING (
    public.is_super_admin()
    OR EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.id = vehicle_tasks.vehicle_id
        AND (v.branch_id)::text = (public.get_current_user_branch())::text
    )
  );

-- 5F. audit_logs
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "audit_logs_read_super_admin" ON public.audit_logs;
DROP POLICY IF EXISTS "audit_logs_select_super_admin_only" ON public.audit_logs;
DROP POLICY IF EXISTS "audit_logs_client_mutation_block" ON public.audit_logs;

CREATE POLICY "audit_logs_select_super_admin_only" ON public.audit_logs
  FOR SELECT
  TO authenticated
  USING (public.is_super_admin());

CREATE POLICY "audit_logs_client_mutation_block" ON public.audit_logs
  FOR INSERT
  TO authenticated, anon
  WITH CHECK (FALSE);

-- ------------------------------------------------------------------------------
-- 6. HARDEN SECURITY DEFINER RPCs (Auth + Branch/Role Checks + search_path)
-- ------------------------------------------------------------------------------

-- 6A. intake_vehicle (checks auth + branch authorization)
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
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_effective_branch VARCHAR(50);
  v_vehicle_id UUID;
  v_log_id UUID;
  v_now TIMESTAMPTZ := NOW();
  v_task RECORD;
BEGIN
  v_effective_branch := public.assert_branch_access(p_branch_id);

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
    FALSE, v_effective_branch,
    p_assigned_advisor, p_vehicle_type
  ) RETURNING id INTO v_vehicle_id;

  INSERT INTO public.stage_logs (
    vehicle_id, to_zone, visit_number, entered_at,
    work_started_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, technician_name, branch_id
  ) VALUES (
    v_vehicle_id, p_target_zone::bay_zone, 1, v_now,
    NULL, 0, 0, 0,
    'Job Supervisor', p_technician_name, v_effective_branch
  ) RETURNING id INTO v_log_id;

  IF jsonb_array_length(p_tasks) > 0 THEN
    FOR v_task IN SELECT * FROM jsonb_to_recordset(p_tasks) AS t(task_name TEXT, task_type TEXT, is_required BOOLEAN)
    LOOP
      INSERT INTO public.vehicle_tasks (
        vehicle_id, branch_id, task_name, task_type, is_required, is_completed
      ) VALUES (
        v_vehicle_id, v_effective_branch, v_task.task_name, v_task.task_type::task_type,
        COALESCE(v_task.is_required, TRUE), FALSE
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('success', true, 'vehicle_id', v_vehicle_id, 'log_id', v_log_id);
END;
$$;

-- 6B. start_stage_work (supports optional offline p_occurred_at + branch check)
CREATE OR REPLACE FUNCTION public.start_stage_work(
  p_vehicle_id UUID,
  p_tech_name VARCHAR(255) DEFAULT NULL,
  p_occurred_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_branch_id VARCHAR(50);
  v_log_id UUID;
  v_entered TIMESTAMPTZ;
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
  v_idle INT;
BEGIN
  SELECT branch_id INTO v_branch_id FROM public.vehicles WHERE id = p_vehicle_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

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
$$;

-- 6C. transfer_vehicle_zone (sets branch_id on new stage_log + offline p_occurred_at + branch check)
CREATE OR REPLACE FUNCTION public.transfer_vehicle_zone(
  p_vehicle_id UUID,
  p_to_zone VARCHAR(50),
  p_moved_by VARCHAR(255) DEFAULT 'Staff',
  p_occurred_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_old_zone VARCHAR(50);
  v_branch_id VARCHAR(50);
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
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
BEGIN
  SELECT current_zone, branch_id, has_additional_repairs, COALESCE(is_paused, FALSE)
  INTO v_old_zone, v_branch_id, v_has_repairs, v_is_paused
  FROM public.vehicles
  WHERE id = p_vehicle_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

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
    vehicle_id, branch_id, from_zone, to_zone, visit_number,
    entered_at, duration_seconds, idle_seconds, active_seconds,
    moved_by, is_dispatched
  ) VALUES (
    p_vehicle_id, v_branch_id, v_old_zone::bay_zone, p_to_zone::bay_zone, v_next_visit,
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
$$;

-- 6D. finish_vehicle_job (offline p_occurred_at + branch check)
CREATE OR REPLACE FUNCTION public.finish_vehicle_job(
  p_vehicle_id UUID,
  p_advisor_name VARCHAR(255) DEFAULT 'Service Advisor',
  p_occurred_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_branch_id VARCHAR(50);
  v_old_log_id UUID;
  v_old_entered TIMESTAMPTZ;
  v_intake_at TIMESTAMPTZ;
  v_now TIMESTAMPTZ := COALESCE(LEAST(p_occurred_at, NOW()), NOW());
  v_duration INT;
  v_break INT;
  v_total_break INT;
BEGIN
  SELECT branch_id, COALESCE(intake_at, created_at)
  INTO v_branch_id, v_intake_at
  FROM public.vehicles
  WHERE id = p_vehicle_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Vehicle not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  SELECT id, entered_at INTO v_old_log_id, v_old_entered
  FROM public.stage_logs
  WHERE vehicle_id = p_vehicle_id AND exited_at IS NULL
  ORDER BY entered_at DESC
  LIMIT 1;

  IF v_old_log_id IS NOT NULL THEN
    v_now := GREATEST(v_now, v_old_entered);
    v_duration := GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_old_entered))::INT);
    v_break := public.calculate_break_overlap_seconds(v_old_entered, v_now);
    UPDATE public.stage_logs
    SET exited_at = v_now,
        duration_seconds = v_duration,
        idle_seconds = 0,
        break_seconds = v_break,
        is_dispatched = TRUE
    WHERE id = v_old_log_id;
  END IF;

  v_total_break := public.calculate_break_overlap_seconds(COALESCE(v_intake_at, v_now), v_now);

  UPDATE public.vehicles
  SET current_zone = 'completed',
      is_finished = TRUE,
      completed_at = v_now,
      effective_completed_at = COALESCE(effective_completed_at, v_now),
      total_break_seconds = v_total_break,
      status = 'finished',
      is_paused = FALSE,
      paused_at = NULL,
      updated_at = v_now
  WHERE id = p_vehicle_id;

  RETURN jsonb_build_object('success', true, 'completed_at', v_now);
END;
$$;

-- 6E. toggle_task_completion (branch check)
CREATE OR REPLACE FUNCTION public.toggle_task_completion(
  p_task_id UUID,
  p_is_completed BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_vehicle_id UUID;
  v_branch_id VARCHAR(50);
  v_task_type VARCHAR(50);
  v_target_zone bay_zone;
BEGIN
  SELECT vt.vehicle_id, v.branch_id
  INTO v_vehicle_id, v_branch_id
  FROM public.vehicle_tasks vt
  JOIN public.vehicles v ON v.id = vt.vehicle_id
  WHERE vt.id = p_task_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Task not found');
  END IF;
  PERFORM public.assert_branch_access(v_branch_id);

  UPDATE public.vehicle_tasks
  SET is_completed = p_is_completed,
      completed_at = CASE WHEN p_is_completed THEN NOW() ELSE NULL END,
      completed_by = CASE WHEN p_is_completed THEN COALESCE(completed_by, 'Technician') ELSE NULL END
  WHERE id = p_task_id
  RETURNING task_type INTO v_task_type;

  v_target_zone := CASE
    WHEN v_task_type = 'general_service' THEN 'workshop'::bay_zone
    WHEN v_task_type = 'wheel_alignment' THEN 'alignment'::bay_zone
    WHEN v_task_type = 'hoist_service' THEN 'hoist'::bay_zone
    ELSE NULL
  END;

  IF v_target_zone IS NOT NULL THEN
    UPDATE public.stage_logs
    SET work_completed_at = CASE WHEN p_is_completed THEN NOW() ELSE NULL END
    WHERE vehicle_id = v_vehicle_id
      AND to_zone = v_target_zone
      AND exited_at IS NULL;
  END IF;

  RETURN jsonb_build_object('success', true);
END;
$$;

-- 6F. reconcile_daily_vehicles (enforces caller branch access)
CREATE OR REPLACE FUNCTION public.reconcile_daily_vehicles(
  p_branch_id VARCHAR(50) DEFAULT 'orugodawatta_sec5'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_effective_branch VARCHAR(50);
  v_completed_count INT := 0;
  v_deleted_count INT := 0;
  v_today_start TIMESTAMPTZ := (DATE_TRUNC('day', NOW() AT TIME ZONE 'Asia/Colombo') AT TIME ZONE 'Asia/Colombo');
BEGIN
  v_effective_branch := public.assert_branch_access(p_branch_id);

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
      idle_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - entered_at))::INT),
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
$$;

-- 6G. get_audit_logs_paginated (strict super_admin assertion restored)
CREATE OR REPLACE FUNCTION public.get_audit_logs_paginated(
  p_branch_id VARCHAR(50) DEFAULT NULL,
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_limit INT DEFAULT 50,
  p_offset INT DEFAULT 0
)
RETURNS TABLE (
  id UUID,
  action VARCHAR(50),
  entity_type VARCHAR(50),
  entity_id UUID,
  vehicle_no VARCHAR(50),
  actor_name VARCHAR(255),
  actor_role VARCHAR(50),
  actor_email VARCHAR(255),
  branch_id VARCHAR(50),
  changed_fields JSONB,
  old_values JSONB,
  new_values JSONB,
  metadata JSONB,
  created_at TIMESTAMPTZ,
  action_timestamp TIMESTAMPTZ,
  is_offline_sync BOOLEAN,
  total_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_total BIGINT;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Access Denied: Only Super Administrators can query audit logs.'
      USING ERRCODE = '42501';
  END IF;

  SELECT COUNT(*) INTO v_total
  FROM public.audit_logs a
  WHERE (p_branch_id IS NULL OR a.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR a.action_timestamp >= p_start_date)
    AND (p_end_date IS NULL OR a.action_timestamp <= p_end_date)
    AND (
      p_search IS NULL OR TRIM(p_search) = ''
      OR a.vehicle_no ILIKE '%' || p_search || '%'
      OR a.actor_name ILIKE '%' || p_search || '%'
      OR a.action ILIKE '%' || p_search || '%'
    )
    AND (
      p_category IS NULL OR p_category = 'all'
      OR (p_category = 'holds' AND a.action IN ('HOLD_OVERRIDE_PAUSED', 'HOLD_OVERRIDE_RESUMED'))
      OR (p_category = 'urgency' AND a.action = 'URGENCY_MODIFIED')
      OR (p_category = 'plate' AND a.action = 'PLATE_MODIFIED')
      OR (p_category = 'remarks' AND a.action = 'REMARKS_MODIFIED')
      OR (p_category = 'transfers' AND a.action IN ('BAY_TRANSFERRED', 'SECTION_TRANSFER'))
      OR (p_category = 'intake_delete' AND a.action IN ('VEHICLE_CREATED', 'DELETE_VEHICLE'))
      OR (p_category = 'completions' AND a.action IN ('TASK_COMPLETED', 'JOB_COMPLETED'))
      OR (p_category = 'users' AND a.action = 'USER_ROLE_CHANGED')
    );

  RETURN QUERY
  SELECT
    a.id, a.action, a.entity_type, a.entity_id, a.vehicle_no,
    a.actor_name, a.actor_role, a.actor_email, a.branch_id,
    a.changed_fields, a.old_values, a.new_values, a.metadata,
    a.created_at,
    COALESCE(a.action_timestamp, a.created_at) AS action_timestamp,
    (a.action_timestamp IS NOT NULL AND a.created_at IS NOT NULL AND ABS(EXTRACT(EPOCH FROM (a.created_at - a.action_timestamp))) > 60) AS is_offline_sync,
    v_total AS total_count
  FROM public.audit_logs a
  WHERE (p_branch_id IS NULL OR a.branch_id = p_branch_id)
    AND (p_start_date IS NULL OR a.action_timestamp >= p_start_date)
    AND (p_end_date IS NULL OR a.action_timestamp <= p_end_date)
    AND (
      p_search IS NULL OR TRIM(p_search) = ''
      OR a.vehicle_no ILIKE '%' || p_search || '%'
      OR a.actor_name ILIKE '%' || p_search || '%'
      OR a.action ILIKE '%' || p_search || '%'
    )
    AND (
      p_category IS NULL OR p_category = 'all'
      OR (p_category = 'holds' AND a.action IN ('HOLD_OVERRIDE_PAUSED', 'HOLD_OVERRIDE_RESUMED'))
      OR (p_category = 'urgency' AND a.action = 'URGENCY_MODIFIED')
      OR (p_category = 'plate' AND a.action = 'PLATE_MODIFIED')
      OR (p_category = 'remarks' AND a.action = 'REMARKS_MODIFIED')
      OR (p_category = 'transfers' AND a.action IN ('BAY_TRANSFERRED', 'SECTION_TRANSFER'))
      OR (p_category = 'intake_delete' AND a.action IN ('VEHICLE_CREATED', 'DELETE_VEHICLE'))
      OR (p_category = 'completions' AND a.action IN ('TASK_COMPLETED', 'JOB_COMPLETED'))
      OR (p_category = 'users' AND a.action = 'USER_ROLE_CHANGED')
    )
  ORDER BY COALESCE(a.action_timestamp, a.created_at) DESC
  LIMIT p_limit OFFSET p_offset;
END;
$$;

-- 6H. Administrative / Retention RPCs (strict super_admin / backend-only guards)
CREATE OR REPLACE FUNCTION public.purge_records_older_than_90_days()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_purged_count INT := 0;
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '90 days';
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Access Denied: Administrator privileges required.'
      USING ERRCODE = '42501';
  END IF;

  WITH purged AS (
    DELETE FROM public.vehicles
    WHERE created_at < v_cutoff
      AND is_finished = TRUE
    RETURNING id
  )
  SELECT COUNT(*) INTO v_purged_count FROM purged;

  RETURN jsonb_build_object('success', true, 'purged_count', v_purged_count);
END;
$$;

CREATE OR REPLACE FUNCTION public.start_branch_trial(
  p_branch_id VARCHAR(50),
  p_days INT DEFAULT 14
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_expires TIMESTAMPTZ;
  v_branch_name VARCHAR(255);
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Access Denied: Only Super Administrators can modify branch licensing.'
      USING ERRCODE = '42501';
  END IF;

  v_expires := NOW() + (p_days || ' days')::INTERVAL;
  UPDATE public.workplaces
  SET is_trial = TRUE, trial_expires_at = v_expires
  WHERE id = p_branch_id
  RETURNING name INTO v_branch_name;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'error', 'Workplace branch not found: ' || p_branch_id);
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE, 'branch_id', p_branch_id,
    'branch_name', v_branch_name, 'is_trial', TRUE,
    'trial_expires_at', v_expires, 'days_granted', p_days
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.extend_branch_trial(
  p_branch_id VARCHAR(50),
  p_additional_days INT DEFAULT 7
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_current_expires TIMESTAMPTZ;
  v_new_expires TIMESTAMPTZ;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Access Denied: Only Super Administrators can modify branch licensing.'
      USING ERRCODE = '42501';
  END IF;

  SELECT trial_expires_at INTO v_current_expires FROM public.workplaces WHERE id = p_branch_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'error', 'Branch not found');
  END IF;

  IF v_current_expires IS NULL OR v_current_expires < NOW() THEN
    v_new_expires := NOW() + (p_additional_days || ' days')::INTERVAL;
  ELSE
    v_new_expires := v_current_expires + (p_additional_days || ' days')::INTERVAL;
  END IF;

  UPDATE public.workplaces
  SET is_trial = TRUE, trial_expires_at = v_new_expires
  WHERE id = p_branch_id;

  RETURN jsonb_build_object(
    'success', TRUE, 'branch_id', p_branch_id,
    'is_trial', TRUE, 'trial_expires_at', v_new_expires,
    'additional_days', p_additional_days
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.convert_branch_to_licensed(
  p_branch_id VARCHAR(50)
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Access Denied: Only Super Administrators can modify branch licensing.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.workplaces
  SET is_trial = FALSE, trial_expires_at = NULL
  WHERE id = p_branch_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'error', 'Branch not found');
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE, 'branch_id', p_branch_id,
    'is_trial', FALSE, 'message', 'Branch successfully converted to Full Permanent License'
  );
END;
$$;

-- 6I. Report RPC branch access guard inside get_service_report_data
-- Recreates wrapper check around branch access for get_service_report_data & KPIs
CREATE OR REPLACE FUNCTION public.get_service_report_data(
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_branch_id VARCHAR(50) DEFAULT NULL,
  p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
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
    v.is_paused, v.paused_at, v.pause_reason, v.is_booking, v.has_additional_repairs,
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

CREATE OR REPLACE FUNCTION public.get_service_report_kpis(
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_branch_id VARCHAR(50) DEFAULT NULL,
  p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_report JSONB;
BEGIN
  v_report := public.get_service_report_data(p_start_date, p_end_date, p_branch_id, p_status);
  RETURN (v_report->'summary') || jsonb_build_object(
    'workshopBay', v_report->'workshopBay',
    'alignmentBay', v_report->'alignmentBay',
    'hoistBay', v_report->'hoistBay'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_workshop_performance_kpis(
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_branch_id VARCHAR(50) DEFAULT NULL,
  p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  RETURN public.get_service_report_kpis(p_start_date, p_end_date, p_branch_id, p_status);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. SET IMMUTABLE search_path & LOCK DOWN FUNCTION EXECUTION GRANTS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  fn RECORD;
BEGIN
  -- Set safe search_path on all public functions lacking one (including triggers)
  FOR fn IN
    SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
      AND p.proname <> 'rls_auto_enable'
  LOOP
    EXECUTE format('ALTER FUNCTION public.%I(%s) SET search_path = public, auth, pg_temp', fn.proname, fn.args);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated', fn.proname, fn.args);
  END LOOP;

  -- Revoke public/anon/authenticated direct RPC callability on Supabase event trigger helper if present
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'rls_auto_enable'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated';
  END IF;
END $$;

-- Grant ONLY authenticated RPC execution on client-facing RPCs
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_current_user_branch() TO authenticated;
GRANT EXECUTE ON FUNCTION public.calculate_break_overlap_seconds(TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_active_session(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.intake_vehicle(VARCHAR, VARCHAR, VARCHAR, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, JSONB, VARCHAR, VARCHAR, VARCHAR) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_stage_work(UUID, VARCHAR, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.transfer_vehicle_zone(UUID, VARCHAR, VARCHAR, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.finish_vehicle_job(UUID, VARCHAR, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.toggle_task_completion(UUID, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_daily_vehicles(VARCHAR) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_service_report_data(TIMESTAMPTZ, TIMESTAMPTZ, VARCHAR, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_service_report_kpis(TIMESTAMPTZ, TIMESTAMPTZ, VARCHAR, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_workshop_performance_kpis(TIMESTAMPTZ, TIMESTAMPTZ, VARCHAR, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_audit_logs_paginated(VARCHAR, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, INT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.purge_records_older_than_90_days() TO service_role, authenticated;
GRANT EXECUTE ON FUNCTION public.start_branch_trial(VARCHAR, INT) TO service_role, authenticated;
GRANT EXECUTE ON FUNCTION public.extend_branch_trial(VARCHAR, INT) TO service_role, authenticated;
GRANT EXECUTE ON FUNCTION public.convert_branch_to_licensed(VARCHAR) TO service_role, authenticated;
