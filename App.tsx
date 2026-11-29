import React, { useEffect } from 'react';
import { StyleSheet, View, Text, SafeAreaView, StatusBar, Platform, ActivityIndicator, Animated, Easing } from 'react-native';
import { AuthProvider, useAuth } from './src/context/AuthContext';
import { useVehicleState, useVehicleDispatch, VehicleProvider } from './src/context/VehicleContext';
import { UIProvider, useUI } from './src/context/UIContext';
import { LoginScreen } from './src/components/auth/LoginScreen';
import { TrialExpiredScreen } from './src/components/auth/TrialExpiredScreen';
import { Header } from './src/components/layout/Header';
import { SearchBarRow } from './src/components/layout/SearchBarRow';
import { SegmentedTabs } from './src/components/layout/SegmentedTabs';
import { FloorPlan2D } from './src/components/supervisor/FloorPlan2D';
import { TechnicianStationView } from './src/components/technician/TechnicianStationView';
import { AdvisorInspectionView } from './src/components/advisor/AdvisorInspectionView';
import { WaitingAreaStationView } from './src/components/waiting/WaitingAreaStationView';
import { AddVehicleModal } from './src/components/supervisor/AddVehicleModal';
import { VehicleDetailsModal } from './src/components/shared/VehicleDetailsModal';
import { ServiceReportsModal } from './src/components/reports/ServiceReportsModal';
import { VehicleNoteModal } from './src/components/shared/VehicleNoteModal';
import { ToastBanner } from './src/components/shared/ToastBanner';
import { ErrorBoundary } from './src/components/shared/ErrorBoundary';
import { NavigationTab } from './src/types/vehicle';

import { ThemeProvider, useTheme } from './src/context/ThemeContext';

const navigationTabs: NavigationTab[] = ['overview', 'waiting', 'workshop', 'alignment', 'hoist', 'inspection'];

const TabTransitionWrapper: React.FC<{ activeKey: string; children: React.ReactNode }> = ({ activeKey, children }) => {
  const fadeAnim = React.useRef(new Animated.Value(0.3)).current;

  useEffect(() => {
    fadeAnim.setValue(0.3);
    Animated.timing(fadeAnim, {
      toValue: 1,
      duration: 150,
      easing: Easing.out(Easing.quad),
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, [activeKey]);

  return (
    <Animated.View
      style={[
        {
          flex: 1,
          opacity: fadeAnim,
        },
        Platform.OS === 'web' && ({
          transition: 'opacity 150ms cubic-bezier(0.16, 1, 0.3, 1)',
          willChange: 'opacity',
        } as any),
      ]}
    >
      {children}
    </Animated.View>
  );
};

const AppContent: React.FC = () => {
  const { userProfile } = useAuth();
  const { activeTab } = useVehicleState();
  const { setActiveTab, setCurrentRole } = useVehicleDispatch();
  const { isReportsModalOpen, setIsReportsModalOpen, vehicleNoteModalData, hideVehicleNotes } = useUI();
  const { colors, isDark } = useTheme();
  const [touchStart, setTouchStart] = React.useState<{ x: number; y: number } | null>(null);

  // Automatically direct user to their corresponding home station on login
  useEffect(() => {
    if (userProfile?.role) {
      setCurrentRole(userProfile.role);
      if (userProfile.role === 'advisor') {
        setActiveTab('inspection');
      } else if (userProfile.role === 'foreman') {
        if (userProfile.section === 'hoist') {
          setActiveTab('hoist');
        } else if (userProfile.section === 'alignment') {
          setActiveTab('alignment');
        } else {
          setActiveTab('workshop');
        }
      } else {
        // Management (service_executive, agm, job_controller, workshop_manager)
        setActiveTab('overview');
      }
    }
  }, [userProfile?.role, userProfile?.section]);

  const currentIndex = navigationTabs.indexOf(activeTab);

  const handleTouchStart = (e: any) => {
    const touch = e.nativeEvent.touches ? e.nativeEvent.touches[0] : e.nativeEvent;
    if (touch) {
      setTouchStart({ x: touch.pageX, y: touch.pageY });
    }
  };

  const handleTouchEnd = (e: any) => {
    if (!touchStart) return;
    const touch = e.nativeEvent.changedTouches ? e.nativeEvent.changedTouches[0] : e.nativeEvent;
    if (!touch) return;

    const dx = touch.pageX - touchStart.x;
    const dy = touch.pageY - touchStart.y;

    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 60) {
      if (dx < 0) {
        if (currentIndex < navigationTabs.length - 1) {
          setActiveTab(navigationTabs[currentIndex + 1]);
        }
      } else {
        if (currentIndex > 0) {
          setActiveTab(navigationTabs[currentIndex - 1]);
        }
      }
    }
    setTouchStart(null);
  };

  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const styleId = 'hide-scrollbar-style';
      let style = document.getElementById(styleId);
      if (!style) {
        style = document.createElement('style');
        style.id = styleId;
        style.innerHTML = `
          ::-webkit-scrollbar {
            display: none !important;
            width: 0 !important;
            height: 0 !important;
          }
          * {
            -ms-overflow-style: none !important;
            scrollbar-width: none !important;
          }
        `;
        document.head.appendChild(style);
      }
      return () => {
        if (style && style.parentNode) {
          style.parentNode.removeChild(style);
        }
      };
    }
  }, []);

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: colors.background }]}>
      <StatusBar barStyle={isDark ? "light-content" : "dark-content"} backgroundColor={colors.surface} />
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Header />
        <SegmentedTabs />
        {isReportsModalOpen ? (
          <View style={styles.reportsContainer}>
            <ErrorBoundary
              fallbackTitle="Reports Encountered an Issue"
              fallbackSubtitle="An unexpected issue occurred while rendering reports. Your floor tracking is uninterrupted."
              showBackToFloor={true}
              onBackToFloor={() => setIsReportsModalOpen(false)}
            >
              <ServiceReportsModal />
            </ErrorBoundary>
          </View>
        ) : (
          <>
            <SearchBarRow />
            <View
              style={styles.mainContent}
              onTouchStart={handleTouchStart}
              onTouchEnd={handleTouchEnd}
            >
              <TabTransitionWrapper activeKey={activeTab}>
                {activeTab === 'overview' && <FloorPlan2D />}
                {activeTab === 'waiting' && <WaitingAreaStationView />}
                {(activeTab === 'workshop' || activeTab === 'hoist' || activeTab === 'alignment') && (
                  <TechnicianStationView />
                )}
                {activeTab === 'inspection' && <AdvisorInspectionView />}
              </TabTransitionWrapper>
            </View>
          </>
        )}
        <AddVehicleModal />
        <VehicleDetailsModal />
        <VehicleNoteModal
          visible={Boolean(vehicleNoteModalData)}
          vehicleNo={vehicleNoteModalData?.vehicleNo || ''}
          isUrgent={vehicleNoteModalData?.isUrgent}
          urgentNote={vehicleNoteModalData?.urgentNote}
          remarks={vehicleNoteModalData?.remarks}
          onClose={hideVehicleNotes}
        />
        <ToastBanner />
      </View>
    </SafeAreaView>
  );
};

const AuthGate: React.FC = () => {
  const { isAuthenticated, isAuthLoading, trialInfo, userProfile } = useAuth();
  const { colors } = useTheme();

  if (isAuthLoading) {
    return (
      <View style={[styles.loadingContainer, { backgroundColor: colors.background }]}>
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={[styles.loadingText, { color: colors.textSecondary }]}>Loading...</Text>
      </View>
    );
  }

  if (!isAuthenticated) {
    return <LoginScreen />;
  }

  // Hard Licensing Gate: Lock access if workshop trial has expired (super_admin bypasses to allow admin management)
  if (trialInfo.isExpired && userProfile?.role !== 'super_admin') {
    return <TrialExpiredScreen />;
  }

  return (
    <UIProvider>
      <VehicleProvider>
        <AppContent />
      </VehicleProvider>
    </UIProvider>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <ThemeProvider>
          <AuthGate />
        </ThemeProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight : 0,
  },
  container: {
    flex: 1,
  },
  mainContent: {
    flex: 1,
    padding: 16,
  },
  reportsContainer: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
  },
  loadingText: {
    fontSize: 14,
  },
});
