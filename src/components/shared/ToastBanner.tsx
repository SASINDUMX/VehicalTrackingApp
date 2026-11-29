import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react-native';
import { useUI } from '../../context/UIContext';
import { useTheme } from '../../context/ThemeContext';

/**
 * Non-blocking in-app toast notification banner (replaces native browser/OS alerts per Rule 6.3).
 */
export const ToastBanner: React.FC = () => {
  const { toast, dismissToast } = useUI();
  const { colors } = useTheme();

  if (!toast) return null;

  const palette = {
    error: {
      bg: colors.surfaceElevated,
      border: colors.danger,
      accent: colors.dangerLight,
      Icon: AlertCircle,
    },
    warning: {
      bg: colors.surfaceElevated,
      border: colors.warning,
      accent: colors.warningLight,
      Icon: AlertTriangle,
    },
    success: {
      bg: colors.surfaceElevated,
      border: colors.success,
      accent: colors.successLight,
      Icon: CheckCircle2,
    },
    info: {
      bg: colors.surfaceElevated,
      border: colors.primary,
      accent: colors.primaryLight,
      Icon: Info,
    },
  }[toast.type];

  const IconComp = palette.Icon;

  const content = (
    <View style={styles.overlay} pointerEvents="box-none">
      <View
        style={[
          styles.banner,
          {
            backgroundColor: palette.bg,
            borderColor: palette.border,
          },
        ]}
      >
        <IconComp size={18} color={palette.accent} style={styles.icon} />
        <View style={styles.textCol}>
          <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={1}>
            {toast.title}
          </Text>
          <Text style={[styles.message, { color: colors.textSecondary }]} numberOfLines={3}>
            {toast.message}
          </Text>
        </View>
        <TouchableOpacity
          onPress={dismissToast}
          style={styles.closeBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          activeOpacity={0.7}
        >
          <X size={15} color={colors.textMuted} />
        </TouchableOpacity>
      </View>
    </View>
  );

  // Portal to document.body on web so toasts always appear above RN Web <Modal> layers
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    const reactDom = require('react-dom') as {
      createPortal?: (children: React.ReactNode, container: Element) => React.ReactPortal;
    };
    if (reactDom?.createPortal) {
      return reactDom.createPortal(content, document.body);
    }
  }

  return content;
};

const styles = StyleSheet.create({
  overlay: {
    position: Platform.OS === 'web' ? ('fixed' as any) : 'absolute',
    bottom: 20,
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: Platform.OS === 'web' ? 2147483647 : 9999,
  },
  banner: {
    width: '100%',
    maxWidth: 460,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderLeftWidth: 4,
    ...(Platform.OS === 'web'
      ? ({ boxShadow: '0px 8px 24px rgba(0, 0, 0, 0.35)' } as any)
      : {
          shadowColor: '#000',
          shadowOffset: { width: 0, height: 6 },
          shadowOpacity: 0.3,
          shadowRadius: 12,
          elevation: 8,
        }),
  },
  icon: {
    marginTop: 2,
  },
  textCol: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 13,
    fontWeight: '800',
  },
  message: {
    fontSize: 12,
    lineHeight: 17,
  },
  closeBtn: {
    padding: 2,
  },
});
