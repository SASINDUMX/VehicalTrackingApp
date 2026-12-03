import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, TextInput, Platform } from 'react-native';
import { useVehicleState, useVehicleDispatch } from '../../context/VehicleContext';
import { useUI } from '../../context/UIContext';
import { useVehicleModalTimers } from '../../hooks/useElapsedTimer';
import { usePermissions } from '../../hooks/usePermissions';
import { TaskType, VehicleCategoryType } from '../../types/vehicle';
import { 
  Wrench, Pencil, Save, 
  Clock, Trash2, AlertTriangle,
  CheckSquare, Square, Zap
} from 'lucide-react-native';

import { isValidVehicleNo, formatVehicleNoInput } from '../../utils/vehicleNumberUtils';
import { LicensePlate } from './LicensePlate';
import { StatusPill } from './StatusPill';
import { BaseModal } from './BaseModal';
import { ConfirmModal } from './ConfirmModal';
import { VehicleNotePill } from './VehicleNotePill';
import { TaskSelectorChips } from './TaskSelectorChips';
import { UrgentToggleInput } from './UrgentToggleInput';
import { getBayForTaskType } from '../../utils/vehicleUtils';
import { useTheme } from '../../context/ThemeContext';
import { APP_TERMINOLOGY } from '../../constants/terminology';
import { VehicleTimelineView } from './VehicleTimelineView';

export const VehicleDetailsModal: React.FC = () => {
  const { vehicles, selectedVehicle } = useVehicleState();
  const {
    setSelectedVehicle,
    updateVehicleJobOrder,
    transferToRepairs,
    deleteVehicle,
  } = useVehicleDispatch();
  const { showToast } = useUI();
  const { canAddVehicle, canDeleteVehicle, canEditRemarks, canSetUrgent, canTransferToRepairs } = usePermissions();
  const { colors, isDark } = useTheme();

  const [isEditing, setIsEditing] = useState<boolean>(false);
  const isEditingRef = useRef<boolean>(false);
  const prevSelectedIdRef = useRef<string | null>(selectedVehicle?.id ?? null);
  useEffect(() => {
    isEditingRef.current = isEditing;
  }, [isEditing]);

  const [editPlate, setEditPlate] = useState<string>(() => selectedVehicle?.vehicle_no || '');
  const [selectedTasks, setSelectedTasks] = useState<TaskType[]>(() =>
    selectedVehicle ? selectedVehicle.tasks.filter(t => t.is_required).map(t => t.task_type) : []
  );
  const [remarks, setRemarks] = useState<string>(() => selectedVehicle?.remarks || '');
  const [technicianName, setTechnicianName] = useState<string>(() => selectedVehicle?.technician_name || '');
  const [assignedAdvisor, setAssignedAdvisor] = useState<string>(() => selectedVehicle?.assigned_advisor || '');
  const [vehicleType, setVehicleType] = useState<VehicleCategoryType | null>(() => (selectedVehicle?.vehicle_type as VehicleCategoryType) || null);
  const [isBooking, setIsBooking] = useState<boolean>(() => Boolean(selectedVehicle?.is_booking));
  const [hasAdditionalRepairs, setHasAdditionalRepairs] = useState<boolean>(() => Boolean(selectedVehicle?.has_additional_repairs));
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<boolean>(false);
  const [showTransferRepairsConfirm, setShowTransferRepairsConfirm] = useState<boolean>(false);

  const { activeStageDurationRaw, totalElapsedStr, grossElapsedStr } = useVehicleModalTimers(
    selectedVehicle,
    isEditing
  );
  const [localIsUrgent, setLocalIsUrgent] = useState<boolean>(() => selectedVehicle?.is_urgent || false);
  const [localUrgentNote, setLocalUrgentNote] = useState<string>(() => selectedVehicle?.urgent_note || '');

  useEffect(() => {
    if (!selectedVehicle) {
      prevSelectedIdRef.current = null;
      setIsEditing(false);
      return;
    }

    const isDifferentVehicle = selectedVehicle.id !== prevSelectedIdRef.current;
    prevSelectedIdRef.current = selectedVehicle.id;

    // Never wipe unsaved form inputs when a background Realtime update arrives mid-edit
    if (!isDifferentVehicle && isEditingRef.current && !selectedVehicle.is_finished) {
      return;
    }

    const activeTaskTypes = selectedVehicle.tasks
      .filter(t => t.is_required)
      .map(t => t.task_type);
    setEditPlate(selectedVehicle.vehicle_no);
    setSelectedTasks(activeTaskTypes);
    setRemarks(selectedVehicle.remarks || '');
    setTechnicianName(selectedVehicle.technician_name || '');
    setAssignedAdvisor(selectedVehicle.assigned_advisor || '');
    setVehicleType((selectedVehicle.vehicle_type as VehicleCategoryType) || null);
    setIsBooking(Boolean(selectedVehicle.is_booking));
    setHasAdditionalRepairs(Boolean(selectedVehicle.has_additional_repairs));
    setIsEditing(false);
    setLocalIsUrgent(selectedVehicle.is_urgent || false);
    setLocalUrgentNote(selectedVehicle.urgent_note || '');
  }, [selectedVehicle]);

  if (!selectedVehicle) return null;

  const completedTaskTypes = selectedVehicle.tasks
    .filter(t => t.is_completed)
    .map(t => t.task_type);

  // A task is locked if completed OR already started (stage log has work_started_at)
  const startedTaskTypes = selectedVehicle.tasks
    .filter(t => {
      if (t.is_completed) return false;
      const bay = getBayForTaskType(t.task_type);
      return selectedVehicle.stage_logs.some(l => l.to_zone === bay && Boolean(l.work_started_at));
    })
    .map(t => t.task_type);

  const lockedTaskTypes = [...completedTaskTypes, ...startedTaskTypes];

  const toggleTask = (type: TaskType) => {
    if (lockedTaskTypes.includes(type)) return;
    if (selectedTasks.includes(type)) {
      if (selectedTasks.length > 1) {
        setSelectedTasks(selectedTasks.filter(t => t !== type));
      }
    } else {
      setSelectedTasks([...selectedTasks, type]);
    }
  };

  const handleSaveJobOrder = async () => {
    const cleanPlate = editPlate.trim().toUpperCase();
    const plateChanged = canAddVehicle && cleanPlate !== selectedVehicle.vehicle_no;

    if (plateChanged) {
      if (!isValidVehicleNo(cleanPlate)) {
        showToast('Invalid License Plate', 'Use a valid Sri Lankan format such as CAB-1234 or 300-4234.', 'error');
        return;
      }
      const isDuplicatePlate = vehicles.some(
        v => v.id !== selectedVehicle.id && !v.is_finished && v.vehicle_no.trim().toUpperCase() === cleanPlate
      );
      if (isDuplicatePlate) {
        showToast('Duplicate License Plate', `${cleanPlate} is already active on the floor.`, 'error');
        return;
      }
    }

    setIsSubmitting(true);
    try {
      // Only Master Access can alter job order tasks or core vehicle metadata
      // Non-master roles retain existing tasks/metadata while saving remarks/urgency
      const tasksToSave = canAddVehicle
        ? selectedTasks
        : selectedVehicle.tasks.filter(t => t.is_required).map(t => t.task_type);

      const remarksToSave = canEditRemarks ? remarks : (selectedVehicle.remarks || '');

      const urgencyData = canSetUrgent
        ? { is_urgent: localIsUrgent, urgent_note: localIsUrgent ? (localUrgentNote?.trim() || null) : null }
        : undefined;

      const metadataToSave = canAddVehicle
        ? {
            ...(plateChanged ? { vehicle_no: cleanPlate } : {}),
            technician_name: technicianName.trim() || null,
            assigned_advisor: assignedAdvisor.trim() || null,
            vehicle_type: vehicleType || null,
            is_booking: isBooking,
            ...(!selectedVehicle.is_finished && hasAdditionalRepairs !== Boolean(selectedVehicle.has_additional_repairs)
              ? { has_additional_repairs: hasAdditionalRepairs }
              : {}),
          }
        : undefined;

      // Single consolidated save: updates remarks, urgency, metadata, and changed tasks in 1 batch
      const saved = await updateVehicleJobOrder(
        selectedVehicle.id,
        tasksToSave,
        remarksToSave,
        urgencyData,
        metadataToSave
      );

      if (saved) {
        setIsEditing(false);
        setSelectedVehicle(null);
      }
    } catch (err) {
      console.error('Failed to update Job Order:', err);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <BaseModal
        visible={Boolean(selectedVehicle)}
        onClose={() => setSelectedVehicle(null)}
        maxWidth={680}
        scrollable={true}
        headerLeft={
          <View style={styles.headerLeftRow}>
            <LicensePlate number={selectedVehicle.vehicle_no} size="md" />
            {Boolean(selectedVehicle.vehicle_type) && (
              <StatusPill variant="neutral" label={String(selectedVehicle.vehicle_type).toUpperCase()} size="md" />
            )}
            <VehicleNotePill vehicle={selectedVehicle} size="md" />
          </View>
        }
        headerRight={
          (canAddVehicle || canEditRemarks || canSetUrgent) && !isEditing ? (
            <TouchableOpacity
              style={[styles.editPencilBtn, { backgroundColor: colors.primaryDim, borderColor: colors.primaryBorder }]}
              onPress={() => setIsEditing(true)}
              activeOpacity={0.7}
            >
              <Pencil size={16} color={colors.primaryLight} />
            </TouchableOpacity>
          ) : null
        }
        footer={
          isEditing ? (
            <View style={styles.editFooterRow}>
              <TouchableOpacity
                style={[styles.cancelEditBtn, { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)' }]}
                onPress={() => {
                  setIsEditing(false);
                  setEditPlate(selectedVehicle.vehicle_no);
                  setSelectedTasks(selectedVehicle.tasks.filter(t => t.is_required).map(t => t.task_type));
                  setRemarks(selectedVehicle.remarks || '');
                  setTechnicianName(selectedVehicle.technician_name || '');
                  setAssignedAdvisor(selectedVehicle.assigned_advisor || '');
                  setVehicleType((selectedVehicle.vehicle_type as VehicleCategoryType) || null);
                  setIsBooking(Boolean(selectedVehicle.is_booking));
                  setHasAdditionalRepairs(Boolean(selectedVehicle.has_additional_repairs));
                  setLocalIsUrgent(selectedVehicle.is_urgent || false);
                  setLocalUrgentNote(selectedVehicle.urgent_note || '');
                }}
              >
                <Text style={[styles.cancelEditText, { color: colors.textSecondary }]}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.saveEditBtn,
                  { backgroundColor: colors.primary },
                  isSubmitting && { opacity: 0.5, ...(Platform.OS === 'web' ? ({ pointerEvents: 'none' } as any) : {}) }
                ]}
                onPress={() => { if (!isSubmitting) handleSaveJobOrder(); }}
                activeOpacity={isSubmitting ? 1 : 0.7}
              >
                <Save size={16} color="#ffffff" />
                <Text style={styles.saveEditText}>{isSubmitting ? APP_TERMINOLOGY.actions.saving : APP_TERMINOLOGY.actions.saveJobOrder}</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.footerStandardRow}>
              <View style={[styles.totalTimePill, { backgroundColor: colors.primaryDim, borderColor: colors.primaryBorder }]}>
                <Clock size={16} color={colors.primaryLight} />
                <View style={styles.totalTimeTextCol}>
                  <Text style={[styles.totalTimeText, { color: colors.primaryLight }]}>
                    Net Work: <Text style={{ color: colors.textPrimary, fontWeight: '800' }}>{totalElapsedStr}</Text>
                  </Text>
                  <Text style={[styles.grossTimeSubText, { color: colors.textSecondary }]}>
                    Total Stay: <Text style={{ color: colors.textPrimary, fontWeight: '700' }}>{grossElapsedStr}</Text>
                  </Text>
                </View>
              </View>

              <View style={styles.footerRightButtons}>
                {/* Transfer to Repairs / Return to One-Day Stream Button */}
                {canTransferToRepairs && !selectedVehicle.is_finished && (
                  <TouchableOpacity
                    style={[
                      styles.deleteBtn,
                      {
                        backgroundColor: selectedVehicle.has_additional_repairs ? colors.primaryDim : colors.warningDim,
                        borderColor: selectedVehicle.has_additional_repairs ? colors.primary : colors.warning,
                      }
                    ]}
                    onPress={() => setShowTransferRepairsConfirm(true)}
                    activeOpacity={0.7}
                  >
                    {selectedVehicle.has_additional_repairs ? (
                      <>
                        <Zap size={14} color={isDark ? colors.primaryLight : colors.primary} />
                        <Text style={[styles.deleteBtnText, { color: isDark ? colors.primaryLight : colors.primary }]}>Return to Workshop</Text>
                      </>
                    ) : (
                      <>
                        <Wrench size={14} color={colors.warning} />
                        <Text style={[styles.deleteBtnText, { color: colors.warning }]}>Transfer to Repairs</Text>
                      </>
                    )}
                  </TouchableOpacity>
                )}

                {canDeleteVehicle && (
                  <TouchableOpacity
                    style={[styles.deleteBtn, { backgroundColor: colors.dangerDim, borderColor: colors.dangerBorder }]}
                    onPress={() => setShowDeleteConfirm(true)}
                    activeOpacity={0.7}
                  >
                    <Trash2 size={14} color={colors.danger} />
                    <Text style={[styles.deleteBtnText, { color: colors.danger }]}>Delete</Text>
                  </TouchableOpacity>
                )}

                <TouchableOpacity
                  style={[styles.closeBtn, { backgroundColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)' }]}
                  onPress={() => setSelectedVehicle(null)}
                >
                  <Text style={[styles.closeText, { color: colors.textPrimary }]}>Close</Text>
                </TouchableOpacity>
              </View>
            </View>
          )
        }
      >
        <View style={styles.bodyContent}>
            {isEditing ? (
              /* --- EDIT JOB ORDER FORM MODE --- */
              <View style={styles.editContainer}>
                {canAddVehicle && (
                  <>
                    {/* Plate Editing Input with Sri Lankan Validation */}
                    <View style={styles.remarksEditGroup}>
                      <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>VEHICLE REGISTRATION / LICENSE PLATE:</Text>
                      <TextInput
                        style={[
                          styles.textAreaInput,
                          {
                            backgroundColor: isDark ? 'rgba(0, 0, 0, 0.2)' : 'rgba(0, 0, 0, 0.04)',
                            borderColor: isValidVehicleNo(editPlate) ? colors.success : colors.borderGlass,
                            color: colors.textPrimary,
                            height: 44,
                            paddingVertical: 10,
                            fontWeight: '800',
                            fontSize: 16,
                          }
                        ]}
                        placeholder="e.g. CAB-7712, 300-4234, or WP-1234"
                        placeholderTextColor={colors.textMuted}
                        value={editPlate}
                        onChangeText={(t) => setEditPlate(formatVehicleNoInput(t, editPlate))}
                        autoCapitalize="characters"
                        maxLength={8}
                      />
                      <Text style={{ fontSize: 11, color: isValidVehicleNo(editPlate) ? colors.success : colors.danger, marginTop: 4 }}>
                        {isValidVehicleNo(editPlate) ? '✓ Valid Sri Lankan registration' : '✕ Format: CAB-1234, 300-4234, or 14-1234'}
                      </Text>
                    </View>

                    <TaskSelectorChips
                      selectedTasks={selectedTasks}
                      onToggleTask={toggleTask}
                      completedTasks={completedTaskTypes}
                      startedTasks={startedTaskTypes}
                      title="EDIT WORKSHOP TASKS:"
                      subTitle="Tasks started or completed by technicians are locked and preserved."
                    />

                    {/* Assigned Service Advisor (Optional) */}
                    <View style={styles.remarksEditGroup}>
                      <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>ASSIGNED SERVICE ADVISOR (OPTIONAL):</Text>
                      <TextInput
                        style={[
                          styles.textAreaInput,
                          {
                            backgroundColor: isDark ? 'rgba(0, 0, 0, 0.2)' : 'rgba(0, 0, 0, 0.04)',
                            borderColor: colors.borderGlass,
                            color: colors.textPrimary,
                            height: 44,
                            paddingVertical: 10,
                          }
                        ]}
                        placeholder="e.g. Advisor Car 2, Kasun (leave blank to assign later)"
                        placeholderTextColor={colors.textMuted}
                        value={assignedAdvisor}
                        onChangeText={setAssignedAdvisor}
                        autoCapitalize="words"
                      />
                    </View>

                    {/* Assigned Technician (Optional) */}
                    <View style={styles.remarksEditGroup}>
                      <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>ASSIGNED TECHNICIAN (OPTIONAL):</Text>
                      <TextInput
                        style={[
                          styles.textAreaInput,
                          {
                            backgroundColor: isDark ? 'rgba(0, 0, 0, 0.2)' : 'rgba(0, 0, 0, 0.04)',
                            borderColor: colors.borderGlass,
                            color: colors.textPrimary,
                            height: 44,
                            paddingVertical: 10,
                          }
                        ]}
                        placeholder="e.g. Kasun, Nimal (leave blank to assign later)"
                        placeholderTextColor={colors.textMuted}
                        value={technicianName}
                        onChangeText={setTechnicianName}
                        autoCapitalize="words"
                      />
                    </View>

                    {/* Vehicle Type (Optional single-select) */}
                    <View style={styles.remarksEditGroup}>
                      <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>VEHICLE TYPE (OPTIONAL):</Text>
                      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'nowrap' }}>
                        {[
                          { type: 'car' as const, label: 'CAR' },
                          { type: 'suv' as const, label: 'SUV' },
                          { type: 'lcv' as const, label: 'LCV' },
                          { type: 'van' as const, label: 'VAN' },
                          { type: 'hybrid' as const, label: 'HY' },
                        ].map(item => {
                          const isSelected = vehicleType === item.type;
                          return (
                            <TouchableOpacity
                              key={item.type}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'center',
                                paddingVertical: 9,
                                paddingHorizontal: 4,
                                borderRadius: 10,
                                borderWidth: 1,
                                backgroundColor: isSelected ? colors.primaryDim : (isDark ? 'rgba(255, 255, 255, 0.02)' : 'rgba(0, 0, 0, 0.02)'),
                                borderColor: isSelected ? colors.primary : colors.borderGlass,
                                ...(Platform.OS === 'web' ? ({ cursor: 'pointer' } as any) : {}),
                              }}
                              onPress={() => setVehicleType(isSelected ? null : item.type)}
                              activeOpacity={0.7}
                            >
                              {isSelected ? <CheckSquare size={13} color={colors.primary} /> : <Square size={13} color={colors.textMuted} />}
                              <Text 
                                numberOfLines={1}
                                style={{ 
                                  fontSize: 11, 
                                  fontWeight: isSelected ? '800' : '600', 
                                  color: isSelected ? colors.textPrimary : colors.textSecondary, 
                                  marginLeft: 4 
                                }}
                              >
                                {item.label}
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </View>

                    {/* Additional Flags (Booking & Additional Repairs in one row) */}
                    <View style={styles.remarksEditGroup}>
                      <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>ADDITIONAL (OPTIONAL):</Text>
                      <View style={{ flexDirection: 'row', gap: 10 }}>
                        <TouchableOpacity
                          style={{
                            flex: 1,
                            minWidth: 0,
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 8,
                            paddingVertical: 10,
                            borderRadius: 10,
                            borderWidth: 1,
                            backgroundColor: isBooking ? colors.primaryDim : (isDark ? 'rgba(255, 255, 255, 0.02)' : 'rgba(0, 0, 0, 0.02)'),
                            borderColor: isBooking ? colors.primary : colors.borderGlass,
                          }}
                          onPress={() => setIsBooking(!isBooking)}
                        >
                          {isBooking ? <CheckSquare size={16} color={colors.primary} /> : <Square size={16} color={colors.textMuted} />}
                          <Text style={{ fontSize: 12, fontWeight: '700', color: isBooking ? colors.textPrimary : colors.textSecondary }}>
                            PRIOR BOOKING
                          </Text>
                        </TouchableOpacity>

                        {!selectedVehicle.is_finished && (
                          <TouchableOpacity
                            style={{
                              flex: 1,
                              minWidth: 0,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 8,
                              paddingVertical: 10,
                              borderRadius: 10,
                              borderWidth: 1,
                              backgroundColor: hasAdditionalRepairs ? colors.warningDim : (isDark ? 'rgba(255, 255, 255, 0.02)' : 'rgba(0, 0, 0, 0.02)'),
                              borderColor: hasAdditionalRepairs ? colors.warning : colors.borderGlass,
                            }}
                            onPress={() => setHasAdditionalRepairs(!hasAdditionalRepairs)}
                          >
                            {hasAdditionalRepairs ? <CheckSquare size={16} color={colors.warning} /> : <Square size={16} color={colors.textMuted} />}
                            <Text style={{ fontSize: 12, fontWeight: '700', color: hasAdditionalRepairs ? colors.textPrimary : colors.textSecondary }}>
                              ADDITIONAL REPAIRS
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </View>
                  </>
                )}

                {/* Remarks Section — Edit Mode (Advisors, Workshop Manager, Foremen, Master Access) */}
                {canEditRemarks && (
                  <View style={styles.remarksEditGroup}>
                    <Text style={[styles.editSectionTitle, { color: colors.textSecondary }]}>UPDATE REMARKS / INSTRUCTIONS:</Text>
                    <TextInput
                      style={[
                        styles.textAreaInput,
                        {
                          backgroundColor: isDark ? 'rgba(0, 0, 0, 0.2)' : 'rgba(0, 0, 0, 0.04)',
                          borderColor: colors.borderGlass,
                          color: colors.textPrimary,
                        }
                      ]}
                      placeholder="Enter updated customer requests or service notes..."
                      placeholderTextColor={colors.textMuted}
                      value={remarks}
                      onChangeText={setRemarks}
                      multiline
                      numberOfLines={3}
                    />
                  </View>
                )}

                {/* Urgency Section — Edit Mode (Advisors, Workshop Manager, Master Access) */}
                {canSetUrgent && (
                  <View style={[styles.remarksEditGroup, { marginTop: 4 }]}>
                    <UrgentToggleInput
                      isUrgent={localIsUrgent}
                      onToggleUrgent={setLocalIsUrgent}
                      urgentNote={localUrgentNote}
                      onChangeUrgentNote={setLocalUrgentNote}
                      title={APP_TERMINOLOGY.urgency.sectionTitle}
                      placeholder={APP_TERMINOLOGY.urgency.placeholder}
                    />
                  </View>
                )}
              </View>
            ) : (
              /* --- HIGH-TECH STEPPER TIMELINE STAGE AUDIT MODE --- */
              <VehicleTimelineView
                vehicle={selectedVehicle}
                activeStageDurationRaw={activeStageDurationRaw}
              />
            )}
        </View>
      </BaseModal>

      {/* Delete Confirmation Dialog */}
      <ConfirmModal
        visible={showDeleteConfirm}
        title={APP_TERMINOLOGY.actions.deleteJobSheet}
        subtitle="Permanent Action"
        confirmVariant="danger"
        icon={<AlertTriangle size={20} color={colors.danger} />}
        description={
          <Text style={[styles.confirmBodyText, { color: colors.textSecondary }]}>
            Are you sure you want to permanently delete vehicle{' '}
            <Text style={[styles.confirmBoldPlate, { color: colors.warningLight }]}>
              {selectedVehicle.vehicle_no}
            </Text>
            ?{'\n\n'}This will remove the job sheet, task checklist, and all stage timing logs.
          </Text>
        }
        confirmLabel="Yes, Delete"
        onConfirm={async () => {
          setShowDeleteConfirm(false);
          await deleteVehicle(selectedVehicle.id);
        }}
        onCancel={() => setShowDeleteConfirm(false)}
      />

      {/* Transfer to Repairs / Return to One-Day Confirmation Dialog */}
      <ConfirmModal
        visible={showTransferRepairsConfirm}
        title={selectedVehicle.has_additional_repairs ? 'Return to One-Day Service' : 'Transfer to Major Repairs'}
        subtitle={selectedVehicle.has_additional_repairs ? 'Return to Standard Workshop' : 'Isolate from Speed Benchmarks'}
        confirmVariant={selectedVehicle.has_additional_repairs ? 'primary' : 'warning'}
        icon={selectedVehicle.has_additional_repairs ? <Zap size={20} color={colors.primaryLight} /> : <Wrench size={20} color={colors.warning} />}
        description={
          <Text style={[styles.confirmBodyText, { color: colors.textSecondary }]}>
            {selectedVehicle.has_additional_repairs ? (
              <>
                Return vehicle{' '}
                <Text style={[styles.confirmBoldPlate, { color: colors.primaryLight }]}>
                  {selectedVehicle.vehicle_no}
                </Text>
                {' '}to Workshop?{'\n\n'}
                • The vehicle will move back to the standard workshop floor.{'\n'}
                • It will be measured against standard bay turnaround times.
              </>
            ) : (
              <>
                Transfer vehicle{' '}
                <Text style={[styles.confirmBoldPlate, { color: colors.warningLight }]}>
                  {selectedVehicle.vehicle_no}
                </Text>
                {' '}to Major Repairs?{'\n\n'}
                • The vehicle will move to the Repairs stream and remain in its current bay.{'\n'}
                • Floor turnaround benchmarks and one-day KPIs will strictly exclude this vehicle.{'\n'}
                • Protected from midnight auto-deletion across multi-day stays.
              </>
            )}
          </Text>
        }
        confirmLabel={selectedVehicle.has_additional_repairs ? 'Return to Workshop' : 'Transfer to Repairs'}
        onConfirm={async () => {
          setShowTransferRepairsConfirm(false);
          const nextIsRepairs = !selectedVehicle.has_additional_repairs;
          await transferToRepairs(selectedVehicle.id, nextIsRepairs, nextIsRepairs ? 'major_repair' : undefined);
        }}
        onCancel={() => setShowTransferRepairsConfirm(false)}
      />
    </>
  );
};

const styles = StyleSheet.create({
  headerLeftRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  footerStandardRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, width: '100%' },
  footerRightButtons: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  deleteBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, borderWidth: 1 },
  deleteBtnText: { fontSize: 12, fontWeight: '700' },
  totalTimePill: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, flexShrink: 1 },
  totalTimeTextCol: { gap: 1 },
  totalTimeText: { fontSize: 12, fontWeight: '700' },
  grossTimeSubText: { fontSize: 10.5, fontWeight: '500' },
  editPencilBtn: { borderWidth: 1, padding: 8, borderRadius: 20 },
  bodyContent: { gap: 16 },
  closeBtn: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10, flexShrink: 0 },
  closeText: { fontWeight: '700', fontSize: 13 },
  confirmBodyText: { fontSize: 13, lineHeight: 20 },
  confirmBoldPlate: { fontWeight: '800' },


  /* Edit Mode Styles */
  editContainer: { gap: 14 },
  editSectionTitle: { fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  remarksEditGroup: { gap: 6, marginTop: 10 },
  textAreaInput: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, fontSize: 13, height: 70, textAlignVertical: 'top' },
  editFooterRow: { flexDirection: 'row', gap: 10, width: '100%', justifyContent: 'flex-end' },
  cancelEditBtn: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10 },
  cancelEditText: { fontSize: 13, fontWeight: '600' },
  saveEditBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 10 },
  saveEditText: { color: '#ffffff', fontSize: 13, fontWeight: '700' },
});



