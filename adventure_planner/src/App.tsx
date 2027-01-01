import { useState, useEffect, useRef } from 'react';
import type { User } from '@supabase/supabase-js';
import { AuthScreen } from './AuthScreen';
import { CaltopoTab } from './CaltopoTab';
import { DebriefTab } from './DebriefTab';
import { GearClosetView } from './GearCloset';
import { HelpView } from './HelpView';
import { GearClosetModal } from './GearClosetModal';
import { GlobalNav } from './GlobalNav';
import { SettingsView } from './SettingsView';
import LocationMapPicker from './LocationMapPicker';
import { NotPackedTab } from './NotPackedTab';
import { PackingListTab } from './PackingListTab';
import { PrintAllTabs } from './PrintAllTabs';
import { ShareModal } from './ShareModal';
import { TemplatesView } from './TemplatesView';
import { ChecklistsView } from './ChecklistsView';
import { TripChecklistsTab } from './TripChecklistsTab';
import { useChecklists } from './useChecklists';
import { copyTripChecklists } from './checklists';
import { flushChecklistActions, initChecklistOffline, prefetchTripChecklists } from './checklistOffline';
import { isNetworkError, isOnline, offlineClearUser, offlineGet, offlineKeys, offlineSet } from './offlineStore';
import {
  getOfflineChangeCount,
  isOfflineMode,
  registerOfflineActions,
  reportOfflineChanges,
  setOfflineBusy,
  setOfflineModeUser,
  setOfflinePrompt,
  useOfflineMode,
  useServerRefreshTick,
} from './offlineMode';
import { getPendingCount, reportPending, useOnline } from './syncStatus';
import { pushOfflineChecklists, saveChecklistsForOffline } from './useChecklists';
import { mergeRecords } from './syncMerge';
import { rowToTrip, saveTripSafely } from './tripSync';
import { TripDashboard } from './TripDashboard';
import { TripHeader } from './TripHeader';
import { TripTab } from './TripTab';
import { TripTabsNav } from './TripTabsNav';
import { DayForecastDetail } from './DayForecast';
import { WeatherTab } from './WeatherTab';
import { DEFAULT_STATUSES, INITIAL_CATEGORIES, SAMPLE_GEAR_CLOSET_ITEMS } from './constants';
import { alertDialog, confirmDialog, promptDialog } from './dialogs';
import { getSpeechRecognition, type SpeechRecognitionLike } from './speech';
import { hasLiveSession, supabase } from './supabaseClient';
import { SIMPLE_VIEWS, type AppView } from './tripUtils';
import { STORAGE_KEYS, calcPersonPackingStats, calculateTripStats, clearTripParamsFromUrl, createDefaultTripDashboardFilters, formatDiscussionString, formatWeight, generateId, getCurrentUsername, getStoredViewState, getTripIdFromUrl, getTripUrl, normalizeTripCategories, normalizeVoiceItemName, parseDiscussionString, parseStravaEmbeds, parseTripNumber, parseVoicePackingUpdate, updateAutomaticDifficultyTag } from './tripUtils';
import type { GearClosetItem, Item, NewItemOptions, PackedIn, StatusId, Trip, TripActivity, TripDay } from './types';
import { remapPackedIn } from './packedIn';
import type { StartingDayForecast, WeatherRow } from './weatherUtils';
import { fetchTripDashboardForecast, fetchWeatherForDay, getDayDate, getTodayString, hasForecast, isStormyWeatherCode } from './weatherUtils';
import './App.css';
import { Analytics } from "@vercel/analytics/react";

// How long before a failed weather lookup for the same trip is tried again.
const WEATHER_RETRY_MS = 5 * 60 * 1000;

/**
 * The signed-in user saved in this browser by Supabase, for opening the app
 * offline once the access token has expired. Supabase keeps the session
 * stored when a refresh fails for lack of a connection, and refreshes it
 * once the device is back online.
 */
function getStoredSessionUser(): User | null {
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !/^sb-.+-auth-token$/.test(key)) continue;
      const stored = JSON.parse(window.localStorage.getItem(key) || 'null');
      if (!stored?.refresh_token) continue;
      const storedUser = stored.user ?? JSON.parse(window.localStorage.getItem(`${key}-user`) || 'null')?.user;
      if (storedUser?.id) return storedUser as User;
    }
  } catch {
    // Storage unavailable or unreadable.
  }
  return null;
}

// Thrown when trips can't be loaded from the server for lack of a connection.
class OfflineLoadError extends Error {}

const gearToRow = (item: GearClosetItem, userId: string) => ({
  id: item.id,
  user_id: userId,
  name: item.name,
  category: item.category ?? null,
  weight: item.weight !== undefined && item.weight !== null && item.weight !== '' ? Number(item.weight) : null,
  weight_unit: item.weightUnit ?? null,
  description: item.description ?? null,
  last_modified: item.lastModified ?? Date.now(),
});

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [dashboardFilters, setDashboardFilters] = useState(createDefaultTripDashboardFilters);
  const tripSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  // The last version of each trip sent to Supabase (or, in offline mode,
  // stored on the device). Only trips that changed since are saved, so trips
  // edited elsewhere (another device, a helper, or the Claude connector)
  // aren't overwritten by this tab's stale copy.
  const lastSavedTripsRef = useRef<Map<string, Trip>>(new Map());
  // Each trip as Supabase last had it: what a save expects to find there.
  const serverTripsRef = useRef<Map<string, Trip>>(new Map());
  // Trips being sent right now (a refresh mustn't replace them meanwhile).
  const savingTripIdsRef = useRef<Set<string>>(new Set());
  // Online: trips whose save failed for lack of a connection (retried).
  const unsavedTripIdsRef = useRef<Set<string>>(new Set());
  // Offline mode: trips edited on this device since "Set for offline".
  const pendingTripIdsRef = useRef<Set<string>>(new Set());
  // Set when leaving offline mode, so the next load takes Supabase's trips.
  const takeServerTripsRef = useRef(false);
  const tripsRef = useRef<Trip[]>([]);
  const online = useOnline();
  const refreshTick = useServerRefreshTick();
  // Goes up to reload trips, gear and checklists from Supabase.
  const [serverReloadNonce, setServerReloadNonce] = useState(0);
  const persistPendingTrips = (userId: string) => {
    reportOfflineChanges('trips', pendingTripIdsRef.current.size);
    void offlineSet(offlineKeys.pendingTrips(userId), [...pendingTripIdsRef.current]);
  };
  const noConnectionToastShownRef = useRef(false);
  const clearedOldCopyRef = useRef(false);
  const reportUnsavedTrips = () => reportPending('trips', unsavedTripIdsRef.current.size);
  const [gearCloset, setGearCloset] = useState<GearClosetItem[]>([]);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (message: string, duration = 6000) => {
    setToastMessage(message);
    setTimeout(() => setToastMessage(null), duration);
  };
  const offlineMode = useOfflineMode(user?.id);
  const checklistsState = useChecklists(user?.id, showToast, offlineMode, serverReloadNonce);
  // The open checklist on the Checklists page. Kept in the URL and browser
  // history, so the back button returns to the list.
  const [selectedChecklistId, setSelectedChecklistId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('checklist'));
  // True while the open checklist was opened from the list (so the list is
  // the previous history entry).
  const checklistOpenedFromListRef = useRef(false);
  // The trip the Checklists page was opened from, offered as a way back.
  const [checklistReturnTripId, setChecklistReturnTripId] = useState<string | null>(null);
  // New trips (copies, trips from templates) whose source trip's checklists
  // get linked once the new trip has been saved: new trip id -> source trip id.
  const pendingChecklistCopiesRef = useRef<Map<string, string>>(new Map());

  const [initialTargetTripId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const fromUrl = getTripIdFromUrl();
    const fromSession = window.sessionStorage.getItem('pending_trip_link');
    if (fromSession) {
      try { window.sessionStorage.removeItem('pending_trip_link'); } catch { /* storage unavailable */ }
    }
    return fromUrl || fromSession;
  });
  const initialTargetTripIdRef = useRef<string | null>(initialTargetTripId);

  const [currentTripId, setCurrentTripId] = useState<string | null>(() => {
    if (initialTargetTripId) return initialTargetTripId;
    return getStoredViewState()?.currentTripId ?? null;
  });
  const [view, setView] = useState<AppView>(() => {
    if (initialTargetTripId) return 'trip-detail';
    return getStoredViewState()?.view ?? 'dashboard';
  });
  const [activeTab, setActiveTab] = useState<string>(() => getStoredViewState()?.activeTab ?? 'trip');
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [historyInitialized, setHistoryInitialized] = useState(false);
  const isHandlingPopState = useRef(false);
  const [isListening, setIsListening] = useState<boolean>(false);
  const [lastTranscript, setLastTranscript] = useState<string>('');
  const [askQuestion, setAskQuestion] = useState('');
  const [askAnswer, setAskAnswer] = useState('');
  const [isAsking, setIsAsking] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const tripMenuRef = useRef<HTMLDetailsElement>(null);
  const closeTripMenu = () => {
    if (tripMenuRef.current) tripMenuRef.current.open = false;
  };

  // Close the trip "More" menu on outside click or Escape
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (tripMenuRef.current?.open && !tripMenuRef.current.contains(event.target as Node)) {
        tripMenuRef.current.open = false;
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && tripMenuRef.current?.open) {
        tripMenuRef.current.open = false;
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);
  const [hasForcedDashboard, setHasForcedDashboard] = useState<boolean>(() => Boolean(initialTargetTripId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [caltopoLinkInput, setCaltopoLinkInput] = useState('');
  const [tripTagInput, setTripTagInput] = useState('');

  // Gear Closet picker modal state (for adding from closet to packing tab)
  const [closetPickerOpen, setClosetPickerOpen] = useState(false);
  const [closetPickerCategoryId, setClosetPickerCategoryId] = useState<string | null>(null);
  // When set, the picker is in "link" mode: updates an existing item rather than adding a new row
  const [closetPickerItemId, setClosetPickerItemId] = useState<string | null>(null);
  const [closetPickerPersonId, setClosetPickerPersonId] = useState<string | null>(null);

  // Forecast data keyed by trip id (7-day dashboard)
  const [forecastData, setForecastData] = useState<Record<string, StartingDayForecast[]>>({});
  // The trip count the dashboard last requested forecasts for.
  const dashboardForecastRequestedRef = useRef<number | null>(null);
  // The last trip weather lookup (trip, dates and locations) and when it ran.
  const lastWeatherAttemptRef = useRef<{ key: string; at: number } | null>(null);

  const [caltopoUrlError, setCaltopoUrlError] = useState<string | null>(null);
  const [weatherRows, setWeatherRows] = useState<WeatherRow[]>([]);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [selectedWeatherDetail, setSelectedWeatherDetail] = useState<{ isOpen: boolean; trip: Trip | null; row: WeatherRow | null; day?: TripDay }>({ isOpen: false, trip: null, row: null });
  const [draggedDayId, setDraggedDayId] = useState<string | null>(null);
  const [dragOverDayId, setDragOverDayId] = useState<string | null>(null);
  const [copyListModalOpen, setCopyListModalOpen] = useState(false);
  const [copyListDestinationTripId, setCopyListDestinationTripId] = useState('');
  const [bulkStatusValue, setBulkStatusValue] = useState('');
  const [mapPickerDayId, setMapPickerDayId] = useState<string | null>(null);
  const [editingDayId, setEditingDayId] = useState<string | null>(null);
  const [accessDeniedTrip, setAccessDeniedTrip] = useState<{ id: string } | null>(null);
  const [copiedTripLink, setCopiedTripLink] = useState(false);
  // Signed-out visitor editing a trip that has link sharing on.
  const [guestTripStatus, setGuestTripStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [showGuestSignIn, setShowGuestSignIn] = useState(false);
  const isGuest = !user && guestTripStatus === 'ready';

  const handleCopyTripLink = (tripIdToCopy?: string) => {
    const id = tripIdToCopy || currentTripId;
    if (!id) return;
    const link = getTripUrl(id);
    navigator.clipboard.writeText(link).then(() => {
      setCopiedTripLink(true);
      setToastMessage('Trip link copied to clipboard!');
      setTimeout(() => setCopiedTripLink(false), 2000);
      setTimeout(() => setToastMessage(null), 2500);
    }).catch(() => {
      setToastMessage('Link: ' + link);
      setTimeout(() => setToastMessage(null), 4000);
    });
  };

  // Signing out removes this device's offline copy, so warn first if some
  // edits haven't been saved to the server yet.
  const signOut = async () => {
    const pending = getPendingCount() + (offlineMode ? getOfflineChangeCount() : 0);
    if (pending > 0 && !await confirmDialog({
      title: 'Sign out and lose unsaved changes?',
      message: `${pending} ${pending === 1 ? 'change hasn\'t' : 'changes haven\'t'} been saved to your account yet. ${offlineMode ? 'Tap Set to online first' : 'Connect to the internet first'} to keep ${pending === 1 ? 'it' : 'them'}.`,
      confirmLabel: 'Sign out anyway',
      danger: true,
    })) return;
    if (user) await offlineClearUser(user.id);
    if (offlineMode) setOfflineModeUser(null);
    await initChecklistOffline(null);
    const { error } = await supabase.auth.signOut();
    // Offline, end the session on this device only.
    if (error) await supabase.auth.signOut({ scope: 'local' });
  };

  const navigateToDashboard = () => {
    setAccessDeniedTrip(null);
    setCurrentTripId(null);
    setView('dashboard');
    setActiveTab('trip');
    clearTripParamsFromUrl();
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage.setItem(STORAGE_KEYS.view, view);
      window.sessionStorage.setItem(STORAGE_KEYS.currentTripId, currentTripId || '');
      window.sessionStorage.setItem(STORAGE_KEYS.activeTab, activeTab);

      // Do NOT modify history/URL while initial load is in progress
      if (!historyInitialized || isInitialLoad) return;

      const url = new URL(window.location.href);
      if (view === 'trip-detail' && currentTripId) {
        url.searchParams.set('trip', currentTripId);
        url.searchParams.delete('tripId');
        url.searchParams.delete('join');
        url.searchParams.delete('view');
        url.searchParams.delete('checklist');
      } else if (SIMPLE_VIEWS.includes(view)) {
        url.searchParams.set('view', view);
        if (view === 'checklists' && selectedChecklistId) url.searchParams.set('checklist', selectedChecklistId);
        else url.searchParams.delete('checklist');
        url.searchParams.delete('trip');
        url.searchParams.delete('tripId');
        url.searchParams.delete('join');
      } else {
        url.searchParams.delete('trip');
        url.searchParams.delete('tripId');
        url.searchParams.delete('join');
        url.searchParams.delete('view');
        url.searchParams.delete('checklist');
      }

      if (url.pathname.startsWith('/trip/')) {
        url.pathname = '/';
      }

      const targetUrl = `${url.pathname}${url.search}${url.hash}`;
      const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;

      if (isHandlingPopState.current) {
        isHandlingPopState.current = false;
      } else if (currentFull !== targetUrl) {
        const state = { view, currentTripId, activeTab, checklistId: selectedChecklistId };
        window.history.pushState(state, document.title, targetUrl);
      }
    } catch {
      // Ignore storage errors so the app can keep working.
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- isInitialLoad is read only as a guard; re-running on it would push a duplicate history entry
  }, [view, currentTripId, activeTab, historyInitialized, selectedChecklistId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = (event: PopStateEvent) => {
      isHandlingPopState.current = true;
      setAccessDeniedTrip(null);

      if (event.state) {
        const nextState = event.state as { view: AppView; currentTripId: string | null; activeTab: string; checklistId?: string | null };
        setSelectedChecklistId(nextState.checklistId ?? null);
        setView(nextState.view);
        setCurrentTripId(nextState.currentTripId);
        setActiveTab(nextState.activeTab || 'trip');
        return;
      }

      const urlTripId = getTripIdFromUrl();
      if (urlTripId) {
        setView('trip-detail');
        setCurrentTripId(urlTripId);
        return;
      }

      const params = new URLSearchParams(window.location.search);
      setSelectedChecklistId(params.get('checklist'));
      if (SIMPLE_VIEWS.includes(params.get('view') as AppView)) {
        setView(params.get('view') as AppView);
        setCurrentTripId(null);
      } else {
        setView('dashboard');
        setCurrentTripId(null);
        setActiveTab('trip');
      }
    };

    const initialTripId = initialTargetTripIdRef.current || getTripIdFromUrl() || currentTripId;
    const initialUrl = new URL(window.location.href);
    if (initialTripId) {
      initialUrl.searchParams.set('trip', initialTripId);
      initialUrl.searchParams.delete('tripId');
      initialUrl.searchParams.delete('join');
    }
    if (initialUrl.pathname.startsWith('/trip/')) {
      initialUrl.pathname = '/';
    }
    const initialState = {
      view: initialTripId ? 'trip-detail' : view,
      currentTripId: initialTripId,
      activeTab,
      checklistId: selectedChecklistId,
    };
    window.history.replaceState(initialState, document.title, `${initialUrl.pathname}${initialUrl.search}${initialUrl.hash}`);
    window.addEventListener('popstate', handlePopState);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- marks history ready after the popstate listener is attached
    setHistoryInitialized(true);

    // Clean up speech recognition on unmount
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch { /* already stopped */ }
        recognitionRef.current = null;
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only setup of history and the popstate listener
  }, []);

  // Handle Auth Session
  useEffect(() => {
    console.log('Initializing Supabase Auth session...');
    // Keep the same user object while the same person is signed in, so a
    // token refresh doesn't reload everything.
    const applyUser = (next: User | null) => {
      setUser(previous => (previous && next && previous.id === next.id ? previous : next));
      if (!next) setIsInitialLoad(false);
    };
    // With no connection, an expired session can't be refreshed yet. Keep
    // the person signed in with their stored session (offline mode needs it).
    const offlineUser = () => (!isOnline() ? getStoredSessionUser() : null);

    supabase.auth.getSession().then(({ data: { session }, error }) => {
      console.log('Session initialized:', session ? 'User present' : 'No user');
      applyUser(session?.user ?? (isNetworkError(error) ? getStoredSessionUser() : offlineUser()));
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      console.log('Auth state changed event:', event);
      applyUser(session?.user ?? (event === 'SIGNED_OUT' ? null : offlineUser()));
    });

    return () => subscription.unsubscribe();
  }, []);

  // Load trips from Supabase when user is set
  useEffect(() => {
    if (!user) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears trips when the user signs out
      setTrips([]);
      if (!initialTargetTripIdRef.current) {
        setCurrentTripId(null);
      }
      setAccessDeniedTrip(null);
      return;
    }

    const pendingTripId = initialTargetTripIdRef.current || getTripIdFromUrl() || (typeof window !== 'undefined' ? sessionStorage.getItem('pending_trip_link') : null);

    if (!hasForcedDashboard) {
      if (pendingTripId) {
        setHasForcedDashboard(true);
      } else {
        const restoredState = getStoredViewState();
        const shouldRestoreView = Boolean(restoredState && (
          SIMPLE_VIEWS.includes(restoredState.view)
          || (restoredState.view === 'trip-detail' && restoredState.currentTripId)
        ));
        if (!shouldRestoreView) {
          console.log('Dashboard bootstrap: forcing dashboard view after auth');
          setHasForcedDashboard(true);
          setCurrentTripId(null);
          setView('dashboard');
          setActiveTab('trip');
        } else {
          setHasForcedDashboard(true);
        }
      }
    }

    const loadTrips = async () => {
      console.log('Attempting to load trips for user:', user.id);
      try {
        const targetTripId = initialTargetTripIdRef.current || getTripIdFromUrl() || (typeof window !== 'undefined' ? sessionStorage.getItem('pending_trip_link') : null);
        console.log('loadTrips targetTripId:', targetTripId);
        if (typeof window !== 'undefined' && sessionStorage.getItem('pending_trip_link')) {
          try { sessionStorage.removeItem('pending_trip_link'); } catch { /* storage unavailable */ }
        }

        void initChecklistOffline(user.id);
        // Offline mode: use the copy on this device, and don't touch Supabase.
        if (offlineMode) {
          const [storedTrips, storedPending] = await Promise.all([
            offlineGet<Trip[]>(offlineKeys.trips(user.id)),
            offlineGet<string[]>(offlineKeys.pendingTrips(user.id)),
          ]);
          if (cancelled) return;
          pendingTripIdsRef.current = new Set(Array.isArray(storedPending) ? storedPending : []);
          reportOfflineChanges('trips', pendingTripIdsRef.current.size);
          handleOfflineLoad(Array.isArray(storedTrips) ? storedTrips : [], initialTargetTripIdRef.current);
          return;
        }
        reportOfflineChanges('trips', 0);
        // Online, nothing is kept on the device. Remove any copy left by the
        // automatic offline support of earlier versions.
        if (!clearedOldCopyRef.current) {
          clearedOldCopyRef.current = true;
          void offlineClearUser(user.id);
        }

        if (!await hasLiveSession()) throw new OfflineLoadError('No connection to refresh the session');
        // Let sends in progress finish, so the refresh includes them.
        await tripSaveQueueRef.current;
        if (cancelled) return;

        const { data, error } = await supabase
          .from('trips')
          .select('*')
          .or(`user_id.eq.${user.id},shared_with.cs.{"${(user.email || '').trim().toLowerCase()}"}`)
          .order('last_modified', { ascending: false });

        if (error) {
          console.error('Supabase query error:', error);
          throw error;
        }
        if (cancelled) return;

        const serverTrips: Trip[] = Array.isArray(data) ? data.map(rowToTrip) : [];
        let mappedTrips = mergeWithLocalTrips(serverTrips);

        if (targetTripId) {
          const normalizedTargetId = targetTripId.trim().toLowerCase();
          let foundTarget = mappedTrips.find(t => t.id.toLowerCase() === normalizedTargetId);

          // If not in the bulk list, attempt direct fetch for this trip
          if (!foundTarget) {
            console.log('Target trip not in bulk list, querying single trip:', targetTripId);
            const fetchTargetTrip = async () => (await supabase
              .from('trips')
              .select('*')
              .eq('id', targetTripId)
              .maybeSingle()).data;
            let directData = await fetchTargetTrip();
            const alreadyMember = Boolean(directData && (
              directData.user_id === user.id ||
              (Array.isArray(directData.shared_with) && directData.shared_with.some((e: string) => e.trim().toLowerCase() === user.email?.trim().toLowerCase()))
            ));

            // Opening the link of a trip with link sharing on adds you to it.
            if (!alreadyMember) {
              const { data: joined, error: joinError } = await supabase.rpc('join_public_trip', { p_trip_id: targetTripId });
              if (joinError) {
                console.warn('join_public_trip failed:', joinError);
              } else if (joined) {
                console.log('Joined trip through its public link:', targetTripId);
                directData = await fetchTargetTrip();
              }
            }

            if (directData) {
              const candidate = rowToTrip(directData);

              const isOwner = candidate.userId === user.id;
              const isShared = Boolean(
                user.email &&
                Array.isArray(candidate.sharedWith) &&
                candidate.sharedWith.some(e => e.trim().toLowerCase() === user.email?.trim().toLowerCase())
              );

              if (isOwner || isShared) {
                foundTarget = candidate;
                mappedTrips = [candidate, ...mappedTrips.filter(t => t.id.toLowerCase() !== candidate.id.toLowerCase())];
                serverTripsRef.current.set(candidate.id, candidate);
                lastSavedTripsRef.current.set(candidate.id, candidate);
                tripsRef.current = mappedTrips;
              }
            }
          }

          setTrips(mappedTrips);

          if (foundTarget) {
            const isOwner = foundTarget.userId === user.id;
            const isShared = Boolean(
              user.email &&
              Array.isArray(foundTarget.sharedWith) &&
              foundTarget.sharedWith.some(e => e.trim().toLowerCase() === user.email?.trim().toLowerCase())
            );

            if (isOwner || isShared) {
              console.log('Access GRANTED to trip:', foundTarget.id);
              setCurrentTripId(foundTarget.id);
              setView('trip-detail');
              setAccessDeniedTrip(null);
            } else {
              console.log('Access DENIED to trip:', targetTripId);
              setAccessDeniedTrip({ id: targetTripId });
              setCurrentTripId(null);
            }
          } else {
            console.log('Target trip not found or unauthorized:', targetTripId);
            setAccessDeniedTrip({ id: targetTripId });
            setCurrentTripId(null);
          }
          initialTargetTripIdRef.current = null;
        } else {
          setTrips(mappedTrips);
          setAccessDeniedTrip(null);

          // Only a trip page needs its trip; other pages (Checklists, Gear
          // Closet...) stay put on reload.
          const tripStillExists = currentTripId ? mappedTrips.some(trip => trip.id === currentTripId) : false;
          if (!tripStillExists && (view === 'trip-detail' || currentTripId)) {
            setCurrentTripId(null);
            setView('dashboard');
            setActiveTab('trip');
          }
        }
      } catch (err: unknown) {
        if (cancelled) return;
        if (err instanceof OfflineLoadError || isNetworkError(err)) {
          console.warn('No connection: trips not refreshed.', err);
          if (tripsRef.current.length === 0 && !noConnectionToastShownRef.current) {
            noConnectionToastShownRef.current = true;
            showToast("Can't reach the server. To use the app with no signal, tap 📴 Set for offline while you're connected.", 9000);
          }
          return;
        }
        console.error('Failed to load trips from Supabase:', err);
        setLoadError((err instanceof Error && err.message) || (typeof err === 'object' && err && 'message' in err && String(err.message)) || 'Unknown database error');
      } finally {
        if (!cancelled) setIsInitialLoad(false);
      }
    };

    let cancelled = false;

    // Supabase's trips, except trips with edits on this device that haven't
    // been sent yet keep their local version (the save effect sends them).
    const mergeWithLocalTrips = (fromServer: Trip[]) => {
      const takeServer = takeServerTripsRef.current;
      takeServerTripsRef.current = false;
      const local = takeServer ? [] : tripsRef.current;
      const localById = new Map(local.map(trip => [trip.id, trip]));
      const saved = lastSavedTripsRef.current;
      const hasLocalEdits = (id: string) => localById.has(id)
        && (saved.get(id) !== localById.get(id) || savingTripIdsRef.current.has(id) || unsavedTripIdsRef.current.has(id));
      const serverIds = new Set(fromServer.map(trip => trip.id));
      const nextSaved = new Map<string, Trip>();
      const nextServer = new Map<string, Trip>();
      const merged = fromServer.map(trip => {
        const mine = localById.get(trip.id);
        if (mine && hasLocalEdits(trip.id)) {
          if (saved.has(trip.id)) nextSaved.set(trip.id, saved.get(trip.id)!);
          nextServer.set(trip.id, trip);
          return mine;
        }
        // Unchanged online: keep the same object, so nothing re-renders.
        const keep = mine && mine.lastModified === trip.lastModified && serverTripsRef.current.get(trip.id) === mine
          ? mine : trip;
        nextSaved.set(trip.id, keep);
        nextServer.set(trip.id, keep);
        return keep;
      });
      // Trips made on this device that haven't reached the server yet.
      for (const trip of local) {
        if (!serverIds.has(trip.id) && hasLocalEdits(trip.id) && !serverTripsRef.current.has(trip.id)) merged.push(trip);
      }
      serverTripsRef.current = nextServer;
      lastSavedTripsRef.current = nextSaved;
      tripsRef.current = merged;
      return merged;
    };

    // Offline mode: show the trips stored on this device.
    const handleOfflineLoad = (list: Trip[], targetTripId: string | null) => {
      lastSavedTripsRef.current = new Map(list.map(trip => [trip.id, trip]));
      tripsRef.current = list;
      setTrips(list);
      if (targetTripId) {
        const found = list.find(trip => trip.id.toLowerCase() === targetTripId.trim().toLowerCase());
        if (found) {
          setCurrentTripId(found.id);
          setView('trip-detail');
          setAccessDeniedTrip(null);
        } else {
          showToast("This trip wasn't saved for offline. Tap Set to online to open it.");
        }
        initialTargetTripIdRef.current = null;
      } else {
        const tripStillExists = currentTripId ? list.some(trip => trip.id === currentTripId) : false;
        if (!tripStillExists && view === 'trip-detail') {
          setCurrentTripId(null);
          setView('dashboard');
          setActiveTab('trip');
        }
      }
      setIsInitialLoad(false);
    };

    loadTrips();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reload trips when the signed-in user or offline mode changes, or on a refresh
  }, [user?.id, serverReloadNonce, offlineMode]);

  // Keep tripsRef current for the load and save effects.
  useEffect(() => {
    tripsRef.current = trips;
  }, [trips]);

  // Online: re-read Supabase when the app comes back into view, every
  // minute, and after reconnecting, so edits made elsewhere (another device
  // or the Claude connector) show up.
  useEffect(() => {
    if (refreshTick === 0 || !user || isOfflineMode(user.id)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a refresh signal from outside React
    setServerReloadNonce(value => value + 1);
  }, [refreshTick, user]);

  // Offline mode: keep this device's copy of the trips current.
  useEffect(() => {
    if (!user || isInitialLoad || isGuest || !offlineMode) return;
    const userId = user.id;
    const timeoutId = setTimeout(() => {
      void offlineSet(offlineKeys.trips(userId), trips);
      // Forget pending edits of trips that are gone.
      const ids = new Set(trips.map(trip => trip.id));
      const pending = pendingTripIdsRef.current;
      if ([...pending].some(id => !ids.has(id))) {
        pendingTripIdsRef.current = new Set([...pending].filter(id => ids.has(id)));
        persistPendingTrips(userId);
      }
    }, 300);
    return () => clearTimeout(timeoutId);
   
  }, [trips, user, isInitialLoad, isGuest, offlineMode]);


  // Signed-out visitors can open and edit a trip that has link sharing on.
  useEffect(() => {
    if (user) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- leaves guest mode once someone signs in
      setGuestTripStatus('idle');
      setShowGuestSignIn(false);
      return;
    }
    if (isInitialLoad) return;
    const linkTripId = initialTargetTripId || getTripIdFromUrl();
    if (!linkTripId) {
      setGuestTripStatus('unavailable');
      return;
    }

    let cancelled = false;
    setGuestTripStatus('loading');
    void (async () => {
      const { data, error } = await supabase.rpc('get_public_trip', { p_trip_id: linkTripId });
      if (cancelled) return;
      if (error || !data) {
        if (error) console.warn('get_public_trip failed:', error);
        setGuestTripStatus('unavailable');
        return;
      }
      const publicTrip = normalizeTripCategories({
        id: data.id,
        name: data.name,
        people: data.people || [],
        categories: data.categories || [],
        tags: data.tags || [],
        completed: data.completed === true,
        isPublic: true,
        startDate: data.start_date || '',
        days: data.days || [],
        caltopoUrl: data.caltopo_url || '',
        lastModified: Number(data.last_modified || Date.now())
      });
      setTrips([publicTrip]);
      setCurrentTripId(publicTrip.id);
      setView('trip-detail');
      setGuestTripStatus('ready');
    })();

    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when sign-in state settles
  }, [user, isInitialLoad]);

  // Save a signed-out visitor's edits through the link-sharing function (debounced)
  const lastGuestSaveRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isGuest || trips.length !== 1) {
      lastGuestSaveRef.current = null;
      return;
    }
    const trip = trips[0];
    const payload = {
      name: trip.name,
      people: trip.people,
      categories: trip.categories,
      tags: trip.tags || [],
      completed: trip.completed || false,
      start_date: trip.startDate || '',
      days: trip.days || [],
      caltopo_url: trip.caltopoUrl || '',
      last_modified: trip.lastModified
    };
    const serialized = JSON.stringify(payload);
    if (lastGuestSaveRef.current === null) {
      // Nothing to save for the trip as it was just loaded.
      lastGuestSaveRef.current = serialized;
      return;
    }
    if (lastGuestSaveRef.current === serialized) return;

    const timeoutId = setTimeout(() => {
      lastGuestSaveRef.current = serialized;
      tripSaveQueueRef.current = tripSaveQueueRef.current.then(async () => {
        const { data: saved, error } = await supabase.rpc('save_public_trip', { p_trip_id: trip.id, p_trip: payload });
        if (error || !saved) {
          console.error('Failed to save public trip:', error);
          setToastMessage(error
            ? `Couldn't save your changes: ${error.message}`
            : "Couldn't save your changes. The owner may have turned off link sharing.");
          setTimeout(() => setToastMessage(null), 6000);
        }
      }).catch(error => {
        console.error('Failed to save public trip:', error);
      });
    }, 1000);

    return () => clearTimeout(timeoutId);
  }, [trips, isGuest]);

  // Save trips (debounced). Online, changed trips go to Supabase, merged
  // with any edits made there meanwhile (see tripSync.ts). In offline mode
  // they're kept on this device until "Set to online".
  useEffect(() => {
    if (!user || isInitialLoad || trips.length === 0) return;

    const timeoutId = setTimeout(() => {
      const changedTrips = trips.filter(t => lastSavedTripsRef.current.get(t.id) !== t);
      if (changedTrips.length === 0) return;
      changedTrips.forEach(t => lastSavedTripsRef.current.set(t.id, t));
      if (offlineMode) {
        changedTrips.forEach(t => pendingTripIdsRef.current.add(t.id));
        persistPendingTrips(user.id);
        void offlineSet(offlineKeys.trips(user.id), trips);
        return;
      }
      const userId = user.id;
      const retryLater = (t: Trip) => {
        if (lastSavedTripsRef.current.get(t.id) === t) lastSavedTripsRef.current.delete(t.id);
      };

      tripSaveQueueRef.current = tripSaveQueueRef.current.then(async () => {
        if (isOfflineMode(userId)) {
          changedTrips.forEach(retryLater);
          return;
        }
        if (!await hasLiveSession()) {
          // No connection, or the session isn't refreshed yet: retried on the next refresh.
          changedTrips.forEach(t => { retryLater(t); unsavedTripIdsRef.current.add(t.id); });
          reportUnsavedTrips();
          return;
        }
        for (const t of changedTrips) {
          savingTripIdsRef.current.add(t.id);
          const result = await saveTripSafely(t, serverTripsRef.current.get(t.id), userId);
          savingTripIdsRef.current.delete(t.id);
          if (result.status === 'error') {
            console.error('Failed to save trip to Supabase:', result.error);
            retryLater(t);
            if (isNetworkError(result.error)) {
              unsavedTripIdsRef.current.add(t.id);
            } else {
              showToast(`Couldn't save your changes: ${result.error.message}`);
            }
            continue;
          }
          unsavedTripIdsRef.current.delete(t.id);
          if (result.status === 'gone') {
            serverTripsRef.current.delete(t.id);
            lastSavedTripsRef.current.delete(t.id);
            setTrips(previous => previous.filter(trip => trip.id !== t.id));
            showToast(`“${t.name}” was deleted or is no longer shared with you, so your change wasn't saved.`, 8000);
            continue;
          }
          const saved = result.trip;
          serverTripsRef.current.set(t.id, saved);
          if (result.merged) {
            // Show the combined version. Edits made here meanwhile go on top
            // of it and are saved next.
            const latest = tripsRef.current.find(trip => trip.id === t.id);
            if (latest === t || !latest) {
              lastSavedTripsRef.current.set(t.id, saved);
              setTrips(previous => previous.map(trip => (trip.id === t.id ? saved : trip)));
            } else {
              const rebased = normalizeTripCategories({ ...mergeRecords(t, latest, saved, 'mine').merged, id: t.id, lastModified: Date.now() });
              setTrips(previous => previous.map(trip => (trip.id === t.id ? rebased : trip)));
            }
          }
          const sourceTripId = pendingChecklistCopiesRef.current.get(t.id);
          if (sourceTripId) {
            pendingChecklistCopiesRef.current.delete(t.id);
            void copyTripChecklists(sourceTripId, t.id);
          }
        }
        reportUnsavedTrips();
      }).catch(error => {
        console.error('Failed to save trips to Supabase:', error);
        changedTrips.forEach(retryLater);
      });
    }, 1000);

    return () => clearTimeout(timeoutId);
   
  }, [trips, isInitialLoad, user, online, refreshTick, offlineMode]);

  // The last version of each gear item sent to (or loaded from) Supabase,
  // or in offline mode, stored on the device.
  const lastSavedGearRef = useRef<Map<string, GearClosetItem>>(new Map());
  // Offline mode: gear items edited, and ones removed, since "Set for offline".
  const pendingGearIdsRef = useRef<Set<string>>(new Set());
  const deletedGearIdsRef = useRef<Set<string>>(new Set());
  const gearClosetRef = useRef<GearClosetItem[]>([]);
  const persistPendingGear = (userId: string) => {
    reportOfflineChanges('gear', pendingGearIdsRef.current.size + deletedGearIdsRef.current.size);
    void offlineSet(offlineKeys.pendingGear(userId), [...pendingGearIdsRef.current]);
    void offlineSet(offlineKeys.deletedGear(userId), [...deletedGearIdsRef.current]);
  };

  // Load the gear closet (from Supabase, or in offline mode from this device)
  useEffect(() => {
    if (!user) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears the gear closet when the user signs out
      setGearCloset([]);
      lastSavedGearRef.current = new Map();
      gearClosetRef.current = [];
      pendingGearIdsRef.current = new Set();
      deletedGearIdsRef.current = new Set();
      reportOfflineChanges('gear', 0);
      return;
    }

    let cancelled = false;
    const userId = user.id;
    const loadGearCloset = async () => {
      try {
        if (offlineMode) {
          const [storedGear, storedPending, storedDeleted] = await Promise.all([
            offlineGet<GearClosetItem[]>(offlineKeys.gear(userId)),
            offlineGet<string[]>(offlineKeys.pendingGear(userId)),
            offlineGet<string[]>(offlineKeys.deletedGear(userId)),
          ]);
          if (cancelled) return;
          pendingGearIdsRef.current = new Set(Array.isArray(storedPending) ? storedPending : []);
          deletedGearIdsRef.current = new Set(Array.isArray(storedDeleted) ? storedDeleted : []);
          reportOfflineChanges('gear', pendingGearIdsRef.current.size + deletedGearIdsRef.current.size);
          const list = Array.isArray(storedGear) ? storedGear : [];
          lastSavedGearRef.current = new Map(list.map(item => [item.id, item]));
          gearClosetRef.current = list;
          setGearCloset(list);
          return;
        }
        reportOfflineChanges('gear', 0);
        if (!await hasLiveSession()) return;

        const { data, error } = await supabase
          .from('gear_closet')
          .select('*')
          .eq('user_id', user.id)
          .order('last_modified', { ascending: false });

        if (error) {
          console.error('Failed to load gear closet from Supabase:', error);
          return;
        }
        if (cancelled) return;

        if (Array.isArray(data)) {
          const mapped: GearClosetItem[] = data.map(row => ({
            id: row.id,
            userId: row.user_id,
            name: row.name,
            category: row.category ?? undefined,
            weight: row.weight !== null && row.weight !== undefined ? Number(row.weight) : undefined,
            weightUnit: row.weight_unit ?? undefined,
            description: row.description ?? undefined,
            lastModified: row.last_modified ? Number(row.last_modified) : undefined,
          }));
          // Keep items with edits here that haven't been sent yet, and items
          // that haven't changed online (same object, nothing re-renders).
          const saved = lastSavedGearRef.current;
          const local = new Map(gearClosetRef.current.map(item => [item.id, item]));
          const unsent = (id: string) => local.has(id) && saved.get(id) !== local.get(id);
          const nextSaved = new Map<string, GearClosetItem>();
          const merged = mapped.map(item => {
            const mine = local.get(item.id);
            if (mine && unsent(item.id)) return mine;
            const keep = mine && mine.lastModified === item.lastModified ? mine : item;
            nextSaved.set(item.id, keep);
            return keep;
          });
          const serverIds = new Set(mapped.map(item => item.id));
          for (const item of gearClosetRef.current) {
            if (!serverIds.has(item.id) && !saved.has(item.id)) merged.push(item);
          }
          // Items removed here but not yet deleted online stay removed.
          const removedHere = [...saved.keys()].filter(id => !local.has(id) && serverIds.has(id));
          removedHere.forEach(id => nextSaved.set(id, saved.get(id)!));
          const result = merged.filter(item => !removedHere.includes(item.id));
          lastSavedGearRef.current = nextSaved;
          gearClosetRef.current = result;
          setGearCloset(result);
        }
      } catch (err) {
        console.error('Unexpected error loading gear closet:', err);
      }
    };

    loadGearCloset();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the signed-in user or offline mode changes, or on a refresh
  }, [user?.id, serverReloadNonce, offlineMode]);

  useEffect(() => {
    gearClosetRef.current = gearCloset;
  }, [gearCloset]);

  // Save the gear closet on change (debounced). Only items that changed
  // since the last save are written, and only items this tab saved and then
  // removed are deleted, so edits made elsewhere (another device or the
  // Claude connector) aren't overwritten by this tab's stale copy. In offline
  // mode, changes stay on this device until "Set to online".
  useEffect(() => {
    if (!user || isInitialLoad) return;

    const timeoutId = setTimeout(async () => {
      const saved = lastSavedGearRef.current;
      const current = gearCloset;
      const changed = current.filter(item => saved.get(item.id) !== item);
      const currentIds = new Set(current.map(item => item.id));
      const deletedIds = [...saved.keys()].filter(id => !currentIds.has(id));
      if (changed.length === 0 && deletedIds.length === 0) return;

      if (offlineMode) {
        changed.forEach(item => { saved.set(item.id, item); pendingGearIdsRef.current.add(item.id); });
        deletedIds.forEach(id => {
          saved.delete(id);
          pendingGearIdsRef.current.delete(id);
          deletedGearIdsRef.current.add(id);
        });
        persistPendingGear(user.id);
        void offlineSet(offlineKeys.gear(user.id), current);
        return;
      }

      // Without a connection, the changes wait for the next refresh.
      if (!await hasLiveSession()) return;
      changed.forEach(item => saved.set(item.id, item));
      deletedIds.forEach(id => saved.delete(id));

      if (changed.length > 0) {
        const { error: upsertError } = await supabase.from('gear_closet').upsert(changed.map(item => gearToRow(item, user.id)));
        if (upsertError) {
          console.error('Failed to save gear closet to Supabase:', upsertError);
          changed.forEach(item => {
            if (saved.get(item.id) === item) saved.delete(item.id);
          });
          if (!isNetworkError(upsertError)) showToast(`Couldn't save your gear: ${upsertError.message}`);
        }
      }

      if (deletedIds.length > 0) {
        const { error: deleteError } = await supabase
          .from('gear_closet')
          .delete()
          .in('id', deletedIds);
        if (deleteError) {
          console.error('Failed to delete gear closet items from Supabase:', deleteError);
          // Try the delete again later if it never reached the server.
          if (isNetworkError(deleteError)) {
            const latest = new Set(gearClosetRef.current.map(item => item.id));
            deletedIds.forEach(id => { if (!latest.has(id) && !saved.has(id)) saved.set(id, { id, name: '' }); });
          }
        }
      }
    }, 1000);

    return () => clearTimeout(timeoutId);
   
  }, [gearCloset, user, isInitialLoad, online, refreshTick, offlineMode]);

  // ---- Offline mode ("Set for offline" / "Set to online") ----

  /** Saves a copy of everything on this device and stops syncing with Supabase. */
  const setForOffline = async () => {
    if (!user || offlineMode) return;
    if (!await confirmDialog({
      title: 'Set for offline?',
      message: 'This saves a copy of your trips, packing lists, gear and checklists on this device. While offline mode is on, your changes stay on this device, and changes made elsewhere (other devices, people you share with, Claude) don’t come in. When you’re back online, tap Set to online to send your changes.',
      confirmLabel: 'Set for offline',
    })) return;
    const userId = user.id;
    setOfflineBusy('saving');
    try {
      // Let sends in progress finish first.
      await tripSaveQueueRef.current;
      const connected = isOnline() && await hasLiveSession();
      const tripList = tripsRef.current;
      // Trips not yet saved online count as offline changes.
      const pendingTrips = tripList.filter(trip => serverTripsRef.current.get(trip.id) !== trip).map(trip => trip.id);
      const gearList = gearClosetRef.current;
      const pendingGear = gearList.filter(item => lastSavedGearRef.current.get(item.id) !== item).map(item => item.id);
      await Promise.all([
        offlineSet(offlineKeys.trips(userId), tripList),
        offlineSet(offlineKeys.baseTrips(userId), Object.fromEntries(serverTripsRef.current)),
        offlineSet(offlineKeys.pendingTrips(userId), pendingTrips),
        offlineSet(offlineKeys.gear(userId), gearList),
        offlineSet(offlineKeys.baseGear(userId), Object.fromEntries(gearList.map(item => [item.id, item]))),
        offlineSet(offlineKeys.pendingGear(userId), pendingGear),
        offlineSet(offlineKeys.deletedGear(userId), []),
        saveChecklistsForOffline(userId, checklistsState.checklists),
      ]);
      // Each trip's checklists and check marks, so they open offline.
      await initChecklistOffline(userId);
      const gotChecklists = connected && await prefetchTripChecklists(tripList.map(trip => trip.id));
      setOfflineModeUser(userId);
      showToast(gotChecklists || !connected
        ? (connected
          ? 'Set for offline. Changes stay on this device.'
          : 'Set for offline with what was already open. Trip checklists not opened yet may be missing.')
        : 'Set for offline, but trip checklists could not be saved. Trips, packing and gear are saved.', 4000);
    } catch (error) {
      console.error('Failed to set for offline:', error);
      showToast("Couldn't save a copy on this device.");
    } finally {
      setOfflineBusy(null);
    }
  };

  /** Leaves offline mode: Supabase's data is loaded again. */
  const leaveOfflineMode = async (userId: string) => {
    takeServerTripsRef.current = true;
    pendingTripIdsRef.current = new Set();
    pendingGearIdsRef.current = new Set();
    deletedGearIdsRef.current = new Set();
    await offlineClearUser(userId);
    await initChecklistOffline(null);
    setOfflineModeUser(null);
    setServerReloadNonce(value => value + 1);
  };

  /** Sends the changes made in offline mode, then goes back online. */
  const setToOnline = async () => {
    if (!user || !offlineMode) return;
    const userId = user.id;
    setOfflineBusy('sending');
    try {
      if (!isOnline() || !await hasLiveSession()) {
        showToast("Can't reach the server yet. You're still in offline mode.");
        return;
      }
      // Let the last edits reach the device's copy.
      await new Promise(resolve => setTimeout(resolve, 1300));
      await tripSaveQueueRef.current;

      // Trips
      const [storedTrips, storedBase] = await Promise.all([
        offlineGet<Trip[]>(offlineKeys.trips(userId)),
        offlineGet<Record<string, Trip>>(offlineKeys.baseTrips(userId)),
      ]);
      const tripList = Array.isArray(storedTrips) ? storedTrips : tripsRef.current;
      const baseTrips = storedBase ?? {};
      const notSaved: string[] = [];
      for (const id of [...pendingTripIdsRef.current]) {
        const mine = tripList.find(trip => trip.id === id);
        if (!mine) continue;
        const result = await saveTripSafely(mine, baseTrips[id], userId, { offline: true });
        if (result.status === 'error') {
          if (isNetworkError(result.error)) {
            showToast("Lost the connection while sending. You're still in offline mode; try again shortly.");
            return;
          }
          console.error('Failed to send offline trip:', result.error);
          notSaved.push(mine.name || 'Untitled');
          continue;
        }
        if (result.status === 'gone') {
          notSaved.push(mine.name || 'Untitled');
          continue;
        }
        pendingTripIdsRef.current.delete(id);
        void offlineSet(offlineKeys.pendingTrips(userId), [...pendingTripIdsRef.current]);
        const sourceTripId = pendingChecklistCopiesRef.current.get(id);
        if (sourceTripId) {
          pendingChecklistCopiesRef.current.delete(id);
          void copyTripChecklists(sourceTripId, id);
        }
      }

      // Gear
      const storedGear = (await offlineGet<GearClosetItem[]>(offlineKeys.gear(userId))) ?? gearClosetRef.current;
      const gearToSend = storedGear.filter(item => pendingGearIdsRef.current.has(item.id));
      if (gearToSend.length > 0) {
        const { error } = await supabase.from('gear_closet').upsert(gearToSend.map(item => gearToRow(item, userId)));
        if (error) {
          if (isNetworkError(error)) {
            showToast("Lost the connection while sending. You're still in offline mode; try again shortly.");
            return;
          }
          notSaved.push('gear closet');
        }
      }
      if (deletedGearIdsRef.current.size > 0) {
        const { error } = await supabase.from('gear_closet').delete().in('id', [...deletedGearIdsRef.current]);
        if (error && isNetworkError(error)) {
          showToast("Lost the connection while sending. You're still in offline mode; try again shortly.");
          return;
        }
      }

      // Checklists, then check marks and other checklist actions, in order.
      const checklistResult = await pushOfflineChecklists(userId);
      if (checklistResult.networkError) {
        showToast("Lost the connection while sending. You're still in offline mode; try again shortly.");
        return;
      }
      notSaved.push(...checklistResult.notSaved);
      if (!await flushChecklistActions()) {
        showToast("Lost the connection while sending. You're still in offline mode; try again shortly.");
        return;
      }

      await leaveOfflineMode(userId);
      showToast(notSaved.length > 0
        ? `You're online. Some changes couldn't be saved: ${notSaved.join(', ')}.`
        : "You're online. Your offline changes are saved.", 7000);
    } catch (error) {
      console.error('Failed to set to online:', error);
      showToast("Couldn't send your changes. You're still in offline mode.");
    } finally {
      setOfflineBusy(null);
    }
  };

  /** Drops the changes made in offline mode and goes back online. */
  const discardOfflineChanges = async () => {
    if (!user || !offlineMode) return;
    const count = getOfflineChangeCount();
    if (count > 0 && !await confirmDialog({
      title: `Discard ${count} offline ${count === 1 ? 'change' : 'changes'}?`,
      message: 'Your trips, packing, gear and checklists go back to what is saved online. This can’t be undone.',
      confirmLabel: 'Discard and go online',
      danger: true,
    })) return;
    await leaveOfflineMode(user.id);
    showToast("You're online. Offline changes were discarded.");
  };

  useEffect(() => {
    registerOfflineActions({ setForOffline, setToOnline, discardOfflineChanges });
    return () => registerOfflineActions(null);
  });

  // Offline mode: watch for the connection coming back, or for changes made
  // online (another device or Claude), and offer to "Set to online". Only
  // last_modified is read; nothing is loaded or sent until the person agrees.
  const lostConnectionRef = useRef(false);
  const dismissedSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user || !offlineMode) {
      lostConnectionRef.current = false;
      dismissedSignatureRef.current = null;
      setOfflinePrompt(null);
      return;
    }
    if (!online) {
      lostConnectionRef.current = true;
      setOfflinePrompt(null);
      return;
    }
    let cancelled = false;
    // A check that hangs means there's no usable connection.
    const slowCheck = setTimeout(() => { lostConnectionRef.current = true; }, 8000);
    void (async () => {
      const userId = user.id;
      if (!await hasLiveSession()) {
        lostConnectionRef.current = true;
        return;
      }
      const [{ data: tripRows, error }, { data: checklistRows }] = await Promise.all([
        supabase
          .from('trips')
          .select('id, last_modified')
          .or(`user_id.eq.${userId},shared_with.cs.{"${(user.email || '').trim().toLowerCase()}"}`),
        supabase.from('checklists').select('id, last_modified').eq('user_id', userId),
      ]);
      clearTimeout(slowCheck);
      if (cancelled) return;
      if (error) {
        if (isNetworkError(error)) lostConnectionRef.current = true;
        return;
      }
      if (lostConnectionRef.current) {
        lostConnectionRef.current = false;
        dismissedSignatureRef.current = null;
        setOfflinePrompt('back-online');
        return;
      }
      const [baseTrips, baseChecklists] = await Promise.all([
        offlineGet<Record<string, Trip>>(offlineKeys.baseTrips(userId)),
        offlineGet<Record<string, { lastModified: number }>>(offlineKeys.baseChecklists(userId)),
      ]);
      if (cancelled) return;
      const changedOnline = [
        ...(tripRows ?? []).filter(row => Number(row.last_modified) !== baseTrips?.[row.id]?.lastModified),
        ...(checklistRows ?? []).filter(row => Number(row.last_modified) !== baseChecklists?.[row.id]?.lastModified),
      ];
      if (changedOnline.length === 0) return;
      const signature = changedOnline.map(row => `${row.id}:${row.last_modified}`).sort().join(',');
      // Asked once per set of changes (remembered across reloads).
      const askedKey = `offline-asked:${userId}`;
      try {
        if (sessionStorage.getItem(askedKey) === signature) return;
        sessionStorage.setItem(askedKey, signature);
      } catch { /* storage unavailable */ }
      if (dismissedSignatureRef.current === signature) return;
      dismissedSignatureRef.current = signature;
      setOfflinePrompt('changed-online');
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- checks on each refresh tick and connection change
  }, [user?.id, offlineMode, online, refreshTick]);

  // Gear Closet CRUD handlers
  const addGearClosetItem = (item: Omit<GearClosetItem, 'id' | 'lastModified'>) => {
    const newItem: GearClosetItem = {
      ...item,
      id: generateId(),
      userId: user?.id,
      // eslint-disable-next-line react-hooks/purity -- runs in an event handler, not during render
      lastModified: Date.now(),
    };
    setGearCloset(prev => [...prev, newItem]);
  };

  const updateGearClosetItem = (id: string, updates: Partial<GearClosetItem>) => {
    setGearCloset(prev => prev.map(item => item.id === id ? { ...item, ...updates } : item));
  };

  const deleteGearClosetItem = (id: string) => {
    setGearCloset(prev => prev.filter(item => item.id !== id));
  };

  const addSampleGearItems = () => {
    const newItems: GearClosetItem[] = SAMPLE_GEAR_CLOSET_ITEMS.map(sample => ({
      ...sample,
      id: generateId(),
      userId: user?.id,
      lastModified: Date.now(),
    }));
    setGearCloset(prev => [...prev, ...newItems]);
  };

  // Add item from Gear Closet to packing list tab
  const addItemFromCloset = (categoryId: string, gearItem: GearClosetItem) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: [
                ...cat.items,
                {
                  id: generateId(),
                  name: gearItem.name,
                  description: gearItem.description,
                  weight: gearItem.weight,
                  weightUnit: gearItem.weightUnit,
                  gearClosetItemId: gearItem.id,
                  personStatuses: {},
                  isGroupGear: false,
                  quantity: 1,
                },
              ],
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  // Link an existing packing list item's cell for a specific person to a Gear Closet item (individual choice)
  const linkItemFromCloset = (categoryId: string, itemId: string, personId: string, gearItem: GearClosetItem) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(it =>
                it.id === itemId
                  ? {
                      ...it,
                      personGearItems: {
                        ...(it.personGearItems || {}),
                        [personId]: {
                          name: gearItem.name,
                          description: gearItem.description,
                          weight: gearItem.weight,
                          weightUnit: gearItem.weightUnit,
                          gearClosetItemId: gearItem.id,
                        }
                      }
                    }
                  : it
              ),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  // Remove person-specific gear link and revert back to default row item
  const removePersonGearLink = (categoryId: string, itemId: string, personId: string) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(it => {
                if (it.id !== itemId) return it;
                const updated = { ...(it.personGearItems || {}) };
                delete updated[personId];
                return {
                  ...it,
                  personGearItems: updated,
                };
              }),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  // What an item is packed in: for everyone (personId null) or just one person's copy
  const setPackedIn = (categoryId: string, itemId: string, personId: string | null, pick: PackedIn | null) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(it => {
                if (it.id !== itemId) return it;
                if (!personId) return { ...it, packedIn: pick ?? undefined, personPackedIn: undefined };
                const own = { ...(it.personPackedIn || {}) };
                const sameAsEveryone = (pick?.itemId ?? null) === (it.packedIn?.itemId ?? null)
                  && (pick?.place ?? null) === (it.packedIn?.place ?? null);
                if (sameAsEveryone) delete own[personId];
                else own[personId] = pick;
                return { ...it, personPackedIn: Object.keys(own).length ? own : undefined };
              }),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const setPersonCarriedBy = (categoryId: string, itemId: string, personId: string, carrierId: string | undefined) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(it => {
                if (it.id !== itemId) return it;
                const updated = { ...(it.personCarriedBy || {}) };
                if (carrierId) {
                  updated[personId] = carrierId;
                } else {
                  delete updated[personId];
                }
                return { ...it, personCarriedBy: updated };
              }),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const togglePersonGearWeightType = (
    categoryId: string,
    itemId: string,
    personId: string,
    targetType: 'worn' | 'food'
  ) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(it => {
                if (it.id !== itemId) return it;
                const currentGear = it.personGearItems?.[personId];
                if (!currentGear) return it;
                const newWeightType = currentGear.weightType === targetType ? 'base' : targetType;
                return {
                  ...it,
                  personGearItems: {
                    ...(it.personGearItems || {}),
                    [personId]: {
                      ...currentGear,
                      weightType: newWeightType,
                    },
                  },
                };
              }),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  // Add a new custom item to packing list (optionally save to closet too)
  const addCustomItemToList = (
    categoryId: string,
    itemData: { name: string; description?: string; weight?: number; weightUnit?: string; category?: string },
    saveToCloset: boolean
  ) => {
    if (saveToCloset) {
      addGearClosetItem({
        name: itemData.name,
        description: itemData.description,
        weight: itemData.weight,
        weightUnit: itemData.weightUnit,
        category: itemData.category,
      });
    }
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: [
                ...cat.items,
                {
                  id: generateId(),
                  name: itemData.name,
                  description: itemData.description,
                  weight: itemData.weight,
                  weightUnit: itemData.weightUnit,
                  personStatuses: {},
                  isGroupGear: false,
                  quantity: 1,
                },
              ],
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };


  const createNewTrip = (name: string, userId = user?.id) => {
    if (!userId) return;
    const newTrip: Trip = normalizeTripCategories({
      id: generateId(),
      name,
      people: [],
      categories: INITIAL_CATEGORIES.map(cat => ({
        id: generateId(),
        name: cat,
        items: [],
      })),
      startDate: '',
      days: [],
      caltopoUrl: '',
      debriefDiscussions: [],
      debriefStravaEmbeds: [],
      isTemplate: false,
      userId: userId,
      sharedWith: [],
      lastModified: Date.now(),
    });
    setTrips(prev => [...prev, newTrip]);
    setCurrentTripId(newTrip.id);
    setView('trip-detail');
    setActiveTab('trip');
  };

  const currentTrip = trips.find(t => t.id === currentTripId) || null;

  const updateCurrentTrip = (updater: (trip: Trip) => Trip) => {
    setTrips(prev => prev.map(t => t.id === currentTripId ? updater(t) : t));
  };

  const setMyPackingPerson = (personId: string) => {
    if (!user) return;
    updateCurrentTrip(trip => {
      const selectedPerson = trip.people.find(person => person.id === personId);
      if (selectedPerson?.userId && selectedPerson.userId !== user.id) return trip;
      return {
        ...trip,
        people: trip.people.map(person => ({
          ...person,
          userId: person.id === personId ? user.id : person.userId === user.id ? undefined : person.userId,
        })),
        lastModified: Date.now(),
      };
    });
  };

  const addTripTag = () => {
    const tag = tripTagInput.trim();
    if (!tag) return;
    updateCurrentTrip(trip => {
      if ((trip.tags || []).some(existing => existing.toLowerCase() === tag.toLowerCase())) {
        return trip;
      }
      return { ...trip, tags: [...(trip.tags || []), tag] };
    });
    setTripTagInput('');
  };

  const removeTripTag = (tagToRemove: string) => {
    updateCurrentTrip(trip => ({
      ...trip,
      tags: (trip.tags || []).filter(tag => tag !== tagToRemove),
    }));
  };

  const addPerson = (name: string) => {
    if (!name.trim()) return;
    const newPersonId = generateId();
    updateCurrentTrip(trip => ({
      ...trip,
      people: [...trip.people, { id: newPersonId, name }],
      categories: trip.categories.map(category => ({
        ...category,
        items: category.items.map(item => {
          if (item.isGroupGear && item.carriedByPersonId && item.carriedByPersonId !== newPersonId) {
            return {
              ...item,
              personStatuses: {
                ...item.personStatuses,
                [newPersonId]: 'not-bringing',
              },
            };
          }
          return item;
        }),
      })),
      lastModified: Date.now(),
    }));
  };

  const removePerson = async (personId: string) => {
    const person = currentTrip?.people.find(p => p.id === personId);
    if (!await confirmDialog({
      title: `Remove ${person?.name || 'this person'} from the trip?`,
      message: 'Their packing column will be removed.',
      confirmLabel: 'Remove',
      danger: true,
    })) return;

    updateCurrentTrip(trip => ({
      ...trip,
      people: trip.people.filter(person => person.id !== personId),
      categories: trip.categories.map(category => ({
        ...category,
        items: category.items.map(item => {
          const nextStatuses = { ...item.personStatuses };
          delete nextStatuses[personId];
          return {
            ...item,
            personStatuses: nextStatuses,
            broughtByPersonId: item.broughtByPersonId === personId ? undefined : item.broughtByPersonId,
            carriedByPersonId: item.carriedByPersonId === personId ? undefined : item.carriedByPersonId,
            forPersonIds: item.forPersonIds?.filter(id => id !== personId),
          };
        }),
      })),
      lastModified: Date.now(),
    }));
  };

  // Add an item, optionally with one person's status and a gear closet link set up front
  const addItem = (categoryId: string, name: string, options: NewItemOptions = {}) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const { personId, statusId, gearItem } = options;
    const newItem: Item = { id: generateId(), name: trimmed, personStatuses: {}, isGroupGear: false, quantity: 1 };
    if (personId && statusId && statusId !== 'not-packed') {
      newItem.personStatuses = { [personId]: statusId };
    }
    if (gearItem) {
      if (personId) {
        newItem.personGearItems = {
          [personId]: {
            name: gearItem.name,
            description: gearItem.description,
            weight: gearItem.weight,
            weightUnit: gearItem.weightUnit,
            gearClosetItemId: gearItem.id,
          },
        };
      } else {
        newItem.description = gearItem.description;
        newItem.weight = gearItem.weight;
        newItem.weightUnit = gearItem.weightUnit;
        newItem.gearClosetItemId = gearItem.id;
      }
    }
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? { ...cat, items: [...cat.items, newItem] }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const deleteItem = (categoryId: string, itemId: string) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? { ...cat, items: cat.items.filter(item => item.id !== itemId) }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const isSafeCaltopoUrl = (value: string) => {
    try {
      const url = new URL(value);
      const hostname = url.hostname.toLowerCase();
      return (
        url.protocol === 'https:' &&
        (hostname === 'caltopo.com' || hostname === 'www.caltopo.com')
      );
    } catch {
      return false;
    }
  };

  const updateCaltopoUrl = (url: string) => {
    updateCurrentTrip(trip => ({ ...trip, caltopoUrl: url, lastModified: Date.now() }));
  };

  const handleCaltopoLinkChange = (value: string) => {
    setCaltopoLinkInput(value);
    if (!value.trim()) {
      setCaltopoUrlError(null);
      updateCaltopoUrl('');
      return;
    }

    if (isSafeCaltopoUrl(value)) {
      setCaltopoUrlError(null);
      updateCaltopoUrl(value);
    } else {
      setCaltopoUrlError('Please enter a secure HTTPS URL from caltopo.com.');
    }
  };

  const updateStartDate = (date: string) => {
    updateCurrentTrip(trip => ({ ...trip, startDate: date, lastModified: Date.now() }));
  };

  const addTripDay = () => {
    const newDayId = generateId();
    updateCurrentTrip(trip => ({
      ...trip,
      days: [...(trip.days || []), { id: newDayId, location: '' }],
      lastModified: Date.now(),
    }));
    setEditingDayId(newDayId);
  };

  const updateTripDayLocation = (dayId: string, location: string) => {
    updateCurrentTrip(trip => ({
      ...trip,
      days: (trip.days || []).map(day =>
        day.id === dayId ? { ...day, location } : day
      ),
      lastModified: Date.now(),
    }));
  };

  const deleteTripDay = (dayId: string) => {
    if (editingDayId === dayId) {
      setEditingDayId(null);
    }
    updateCurrentTrip(trip => {
      const removedDay = (trip.days || []).find(day => day.id === dayId);
      const days = (trip.days || []).filter(day => day.id !== dayId);
      const removedMetrics = (removedDay?.activities || []).some(activity =>
        parseTripNumber(activity.miles) !== 0 || parseTripNumber(activity.elevationGain) !== 0
      );
      const updatedTrip = { ...trip, days, lastModified: Date.now() };
      return removedMetrics ? updateAutomaticDifficultyTag(updatedTrip, days) : updatedTrip;
    });
  };

  const addTripDayActivity = (dayId: string) => {
    updateCurrentTrip(trip => ({
      ...trip,
      days: (trip.days || []).map(day =>
        day.id === dayId
          ? {
              ...day,
              activities: [
                ...(day.activities || []),
                {
                  id: generateId(),
                  type: 'hiking',
                  description: '',
                  importance: 'mandatory',
                  miles: '',
                  elevationGain: '',
                  elevationLost: '',
                },
              ],
            }
          : day
      ),
      lastModified: Date.now(),
    }));
  };

  const updateTripDayActivity = (
    dayId: string,
    activityId: string,
    updates: Partial<Omit<TripActivity, 'id'>>
  ) => {
    updateCurrentTrip(trip => {
      let difficultyInputsChanged = false;
      const days = (trip.days || []).map(day =>
        day.id === dayId
          ? {
              ...day,
              activities: (day.activities || []).map(activity => {
                if (activity.id !== activityId) return activity;
                const updatedActivity = { ...activity, ...updates };
                const hasMetrics = parseTripNumber(activity.miles) !== 0 || parseTripNumber(activity.elevationGain) !== 0;
                difficultyInputsChanged = parseTripNumber(activity.miles) !== parseTripNumber(updatedActivity.miles)
                  || parseTripNumber(activity.elevationGain) !== parseTripNumber(updatedActivity.elevationGain)
                  || (hasMetrics && activity.type.trim().toLowerCase() !== updatedActivity.type.trim().toLowerCase());
                return updatedActivity;
              }),
            }
          : day
      );
      const updatedTrip = { ...trip, days, lastModified: Date.now() };
      return difficultyInputsChanged ? updateAutomaticDifficultyTag(updatedTrip, days) : updatedTrip;
    });
  };

  const speak = (text: string) => {
    if (typeof window === 'undefined') return;
    try {
      const utter = new SpeechSynthesisUtterance(text);
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utter);
    } catch (e) {
      console.error('TTS failed', e);
    }
  };

  const askTripQuestion = async (question: string) => {
    const normalizedQuestion = question.trim();
    if (!normalizedQuestion || isAsking) return;
    if (!currentTrip) {
      setAskAnswer('Open a trip before asking a question.');
      return;
    }

    setLastTranscript(normalizedQuestion);
    setAskQuestion(normalizedQuestion);
    setAskAnswer('');

    const packingUpdate = parseVoicePackingUpdate(normalizedQuestion);
    if (packingUpdate) {
      const speaker = user
        ? currentTrip.people.find(person => person.userId === user.id)
        : undefined;
      if (!speaker) {
        const message = 'Choose your packing row in the Packers section before using first-person packing commands.';
        setAskAnswer(message);
        speak(message);
        return;
      }

      const normalizedItemName = normalizeVoiceItemName(packingUpdate.itemName);
      const allItems = currentTrip.categories.flatMap(category =>
        category.items.map(item => ({ category, item }))
      );
      const exactMatches = allItems.filter(({ item }) =>
        normalizeVoiceItemName(item.name) === normalizedItemName
      );
      const categoryMatches = allItems.filter(({ category, item }) =>
        normalizedItemName.includes(normalizeVoiceItemName(item.name))
        && normalizedItemName.includes(normalizeVoiceItemName(category.name))
      );
      const matches = exactMatches.length > 0
        ? exactMatches
        : categoryMatches.length > 0
          ? categoryMatches
          : allItems.filter(({ item }) => {
              const normalizedName = normalizeVoiceItemName(item.name);
              return normalizedName.includes(normalizedItemName) || normalizedItemName.includes(normalizedName);
            });

      if (matches.length === 0) {
        const message = `I couldn't find ${packingUpdate.itemName} on this trip.`;
        setAskAnswer(message);
        speak(message);
        return;
      }
      if (matches.length > 1) {
        const choices = matches.map(({ category, item }) => `${item.name} in ${category.name}`).join(', ');
        const message = `I found more than one match: ${choices}. Please say the category.`;
        setAskAnswer(message);
        speak(message);
        return;
      }

      const [{ category, item }] = matches;
      updateStatus(category.id, item.id, speaker.id, packingUpdate.status);
      const statusLabel = DEFAULT_STATUSES.find(status => status.id === packingUpdate.status)?.label || packingUpdate.status;
      const message = `Marked ${item.name} as ${statusLabel} for ${speaker.name}.`;
      setAskAnswer(message);
      speak(message);
      return;
    }

    setIsAsking(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('Sign in to ask about this trip.');

      const askingPerson = currentTrip.people.find(person => person.userId === session.user.id)?.name || null;
      const peopleById = new Map(currentTrip.people.map(person => [person.id, person.name]));
      const gearById = new Map(gearCloset.map(gear => [gear.id, {
        name: gear.name,
        category: gear.category,
        description: gear.description,
        weight: gear.weight,
        weightUnit: gear.weightUnit,
      }]));
      const personName = (personId: string | undefined) => personId ? peopleById.get(personId) || 'Unknown person' : undefined;
      const tripContext = {
        name: currentTrip.name,
        askingPerson,
        startDate: currentTrip.startDate,
        tags: currentTrip.tags,
        people: currentTrip.people.map(({ name }) => name),
        packingSummary: calcPersonPackingStats(currentTrip, undefined, gearCloset).map(stats => ({
          person: personName(stats.personId),
          packedItems: stats.packedCount,
          includedItems: stats.totalCount,
          weightRecordedForItems: stats.weightedItemCount,
          packedWeight: formatWeight(stats.packedWeightOz),
          packedWeightOz: stats.packedWeightOz,
          packedWeightedItems: stats.packedWeightedItemCount,
          plannedWeight: formatWeight(stats.plannedWeightOz),
          plannedWeightOz: stats.plannedWeightOz,
          plannedBaseWeight: formatWeight(stats.baseWeightOz),
          plannedWornWeight: formatWeight(stats.wornWeightOz),
          plannedFoodWeight: formatWeight(stats.foodWeightOz),
          packedBaseWeight: formatWeight(stats.packedBaseWeightOz),
          packedWornWeight: formatWeight(stats.packedWornWeightOz),
          packedFoodWeight: formatWeight(stats.packedFoodWeightOz),
        })),
        caltopoUrl: currentTrip.caltopoUrl,
        photosUrl: currentTrip.photosUrl,
        weatherStatus: currentTrip.weatherStatus,
        lastWeatherUpdate: currentTrip.lastWeatherUpdate,
        weatherData: currentTrip.weatherData,
        stravaLinks: (currentTrip.debriefStravaEmbeds || []).flatMap(embed =>
          Array.from(embed.matchAll(/https?:\/\/[^\s"'<>]+/g), ([url]) => url)
        ),
        gearClosetItems: gearCloset
          .filter(gear => currentTrip.categories.some(category => category.items.some(item =>
            item.gearClosetItemId === gear.id
            || Object.values(item.personGearItems || {}).some(personGear => personGear.gearClosetItemId === gear.id)
          )))
          .map(({ name, category, description, weight, weightUnit }) => ({ name, category, description, weight, weightUnit })),
        categories: currentTrip.categories.map(category => ({
          name: category.name,
          items: category.items.map(item => ({
            name: item.name,
            description: item.description,
            weight: item.weight,
            weightUnit: item.weightUnit,
            quantity: item.quantity,
            personQuantities: Object.fromEntries(Object.entries(item.personQuantities || {}).map(([personId, quantity]) => [
              personName(personId), quantity,
            ])),
            statuses: Object.fromEntries(Object.entries(item.personStatuses || {}).map(([personId, status]) => [
              personName(personId), status,
            ])),
            isGroupGear: item.isGroupGear,
            broughtBy: personName(item.broughtByPersonId),
            carriedBy: personName(item.carriedByPersonId),
            forPeople: item.forPersonIds?.map(personName),
            personCarriedBy: Object.fromEntries(Object.entries(item.personCarriedBy || {}).map(([personId, carrierId]) => [
              personName(personId), personName(carrierId),
            ])),
            linkedGear: item.gearClosetItemId
              ? gearById.get(item.gearClosetItemId) || {
                  name: item.name,
                  description: item.description,
                  weight: item.weight,
                  weightUnit: item.weightUnit,
                }
              : undefined,
            personGear: Object.fromEntries(Object.entries(item.personGearItems || {}).map(([personId, gear]) => [
              personName(personId), {
                name: gear.name,
                description: gear.description,
                weight: gear.weight,
                weightUnit: gear.weightUnit,
                weightType: gear.weightType || 'base',
                linkedGear: gear.gearClosetItemId
                  ? gearById.get(gear.gearClosetItemId) || {
                      name: gear.name,
                      description: gear.description,
                      weight: gear.weight,
                      weightUnit: gear.weightUnit,
                    }
                  : undefined,
              },
            ])),
          })),
        })),
        days: (currentTrip.days || []).map(day => ({
          location: day.location,
          description: day.description,
          notes: day.notes,
          weatherLinks: day.weatherLinks,
          activities: (day.activities || []).map(activity => ({
            type: activity.type,
            description: activity.description,
            importance: activity.importance,
            miles: activity.miles,
            elevationGain: activity.elevationGain,
            elevationLost: activity.elevationLost,
          })),
        })),
        discussions: (currentTrip.debriefDiscussions || []).map(parseDiscussionString),
      };
      const response = await fetch('/api/ask', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ question: normalizedQuestion, tripContext }),
      });
      const contentType = response.headers.get('content-type') || '';
      const result: { error?: string; answer?: string; missing?: string[] } | null = contentType.includes('application/json')
        ? await response.json()
        : null;
      if (!response.ok) {
        const missing = result?.missing?.length ? ` Missing: ${result.missing.join(', ')}.` : '';
        throw new Error(`${result?.error || `Ask API returned ${response.status}. Check that /api/ask is deployed.`}${missing}`);
      }
      if (!result) throw new Error('Ask API returned a non-JSON response. Check the deployment configuration.');
      const answer = String(result.answer || 'I could not find an answer in this trip.');
      setAskAnswer(answer);
      speak(answer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not answer that question.';
      setAskAnswer(message);
    } finally {
      setIsAsking(false);
    }
  };

  const promptForCustomActivityType = async (currentValue: string) => {
    const result = await promptDialog({
      title: 'Custom activity type',
      label: 'Activity type',
      placeholder: 'e.g. Packrafting',
      defaultValue: currentValue && currentValue !== 'custom' ? currentValue : '',
    });
    return result?.trim() || null;
  };

  const deleteTripDayActivity = (dayId: string, activityId: string) => {
    updateCurrentTrip(trip => {
      const removedActivity = (trip.days || [])
        .find(day => day.id === dayId)?.activities?.find(activity => activity.id === activityId);
      const days = (trip.days || []).map(day =>
        day.id === dayId
          ? { ...day, activities: (day.activities || []).filter(activity => activity.id !== activityId) }
          : day
      );
      const removedMetrics = Boolean(removedActivity && (
        parseTripNumber(removedActivity.miles) !== 0 || parseTripNumber(removedActivity.elevationGain) !== 0
      ));
      const updatedTrip = { ...trip, days, lastModified: Date.now() };
      return removedMetrics ? updateAutomaticDifficultyTag(updatedTrip, days) : updatedTrip;
    });
  };

  const reorderTripDays = (sourceId: string, targetId: string) => {
    updateCurrentTrip(trip => {
      const days = [...(trip.days || [])];
      const sourceIndex = days.findIndex(d => d.id === sourceId);
      const targetIndex = days.findIndex(d => d.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return trip;
      [days[sourceIndex], days[targetIndex]] = [days[targetIndex], days[sourceIndex]];
      return { ...trip, days, lastModified: Date.now() };
    });
  };

  useEffect(() => {
    if (currentTrip) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the CalTopo input when the trip link changes
      setCaltopoLinkInput(currentTrip.caltopoUrl || '');
      setCaltopoUrlError(null);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sync only when the saved CalTopo link changes
  }, [currentTrip?.caltopoUrl]);



  const openWeatherDetail = async (trip: Trip, forecastDate: string) => {
    const day = trip.days?.find((candidate) => candidate.location?.trim()) || trip.days?.[0];
    const location = day?.location || '';
    const row = await fetchWeatherForDay(0, location, forecastDate);
    setSelectedWeatherDetail({ isOpen: true, trip, row, day });
  };

  const closeWeatherDetail = () => {
    setSelectedWeatherDetail({ isOpen: false, trip: null, row: null });
  };

  const updateStatus = (categoryId: string, itemId: string, personId: string, statusId: StatusId) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => 
        cat.id === categoryId 
          ? { 
              ...cat, 
              items: cat.items.map(item => 
                item.id === itemId 
                  ? { ...item, personStatuses: { ...item.personStatuses, [personId]: statusId } }
                  : item
              ) 
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const toggleGroupGear = (categoryId: string, itemId: string, isGroupGear: boolean) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => {
        if (cat.id !== categoryId) return cat;
        return {
          ...cat,
          items: cat.items.map(item => {
            if (item.id !== itemId) return item;

            if (isGroupGear) {
              const updatedStatuses = { ...item.personStatuses };
              if (item.carriedByPersonId) {
                trip.people.forEach(person => {
                  if (person.id === item.carriedByPersonId) {
                    if (updatedStatuses[person.id] === 'not-bringing' || !updatedStatuses[person.id]) {
                      updatedStatuses[person.id] = 'not-packed';
                    }
                  } else {
                    updatedStatuses[person.id] = 'not-bringing';
                  }
                });
              }
              return {
                ...item,
                isGroupGear: true,
                personStatuses: updatedStatuses,
              };
            } else {
              return {
                ...item,
                isGroupGear: false,
                broughtByPersonId: undefined,
                carriedByPersonId: undefined,
                forPersonIds: undefined,
              };
            }
          }),
        };
      }),
      lastModified: Date.now(),
    }));
  };

  const setItemAssignment = (categoryId: string, itemId: string, field: 'broughtByPersonId' | 'carriedByPersonId', personId: string | undefined) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => {
        if (cat.id !== categoryId) return cat;
        return {
          ...cat,
          items: cat.items.map(item => {
            if (item.id !== itemId) return item;

            if (field === 'carriedByPersonId') {
              const updatedStatuses = { ...item.personStatuses };
              if (personId) {
                // Set the carrier to not-packed if previously not-bringing or unset
                if (updatedStatuses[personId] === 'not-bringing' || !updatedStatuses[personId]) {
                  updatedStatuses[personId] = 'not-packed';
                }
                // Automatically set all other people on the trip to 'not-bringing'
                trip.people.forEach(person => {
                  if (person.id !== personId) {
                    updatedStatuses[person.id] = 'not-bringing';
                  }
                });
              }
              return {
                ...item,
                carriedByPersonId: personId,
                personStatuses: updatedStatuses,
              };
            }

            return {
              ...item,
              [field]: personId,
            };
          }),
        };
      }),
      lastModified: Date.now(),
    }));
  };

  const toggleForPerson = (categoryId: string, itemId: string, personId: string, isSelected: boolean) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => {
        if (cat.id !== categoryId) return cat;
        return {
          ...cat,
          items: cat.items.map(item => {
            if (item.id !== itemId) return item;
            const currentFor = item.forPersonIds || [];
            const nextFor = isSelected
              ? [...currentFor, personId]
              : currentFor.filter(id => id !== personId);
            return {
              ...item,
              forPersonIds: nextFor,
            };
          }),
        };
      }),
      lastModified: Date.now(),
    }));
  };

  const updatePersonQuantity = (categoryId: string, itemId: string, personId: string, quantity: number) => {
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => {
        if (cat.id !== categoryId) return cat;
        return {
          ...cat,
          items: cat.items.map(item => {
            if (item.id !== itemId) return item;
            return {
              ...item,
              personQuantities: {
                ...(item.personQuantities || {}),
                [personId]: Math.max(1, quantity),
              },
            };
          }),
        };
      }),
      lastModified: Date.now(),
    }));
  };

  const resetTab = async (categoryId: string) => {
    if (!await confirmDialog({
      title: 'Reset this list to Not Packed?',
      message: 'Every item on this tab goes back to Not Packed for everyone.',
      confirmLabel: 'Reset List',
      danger: true,
    })) return;

    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => 
        cat.id === categoryId 
          ? { ...cat, items: cat.items.map(item => ({ ...item, personStatuses: {} })) }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const setAllTabStatus = (categoryId: string, statusId: string) => {
    if (!currentTrip || !statusId) return;
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat =>
        cat.id === categoryId
          ? {
              ...cat,
              items: cat.items.map(item => ({
                ...item,
                personStatuses: Object.fromEntries(
                  trip.people.map(p => [p.id, statusId])
                ),
              })),
            }
          : cat
      ),
      lastModified: Date.now(),
    }));
  };

  const resetTrip = async () => {
    if (!await confirmDialog({
      title: 'Reset all items to Not Packed?',
      message: 'Every item on every packing list goes back to Not Packed for everyone.',
      confirmLabel: 'Reset Items',
      danger: true,
    })) return;

    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.map(cat => ({
        ...cat,
        items: cat.items.map(item => ({ ...item, personStatuses: {} }))
      })),
      lastModified: Date.now(),
    }));
  };

  const copyCurrentTabToTrip = () => {
    if (!currentTrip || !copyListDestinationTripId) return;
    
    const activeCategory = currentTrip.categories.find(c => c.id === activeTab);
    if (!activeCategory || activeCategory.items.length === 0) {
      void alertDialog('This packing list is empty.', 'Add some items before copying it to another trip.');
      return;
    }

    setTrips(prevTrips => prevTrips.map(trip => {
      if (trip.id === copyListDestinationTripId) {
        const categories = [...(trip.categories || [])];
        const existingCategory = categories.find(c => c.name === activeCategory.name);
        
        const newItems = activeCategory.items.map(item => {
          const personStatuses: Record<string, string> = {};
          trip.people.forEach(person => {
            const matchingSourcePerson = currentTrip.people.find(sourcePerson =>
              sourcePerson.name.trim().toLowerCase() === person.name.trim().toLowerCase()
            );
            if (matchingSourcePerson) {
              const sourceStatus = item.personStatuses[matchingSourcePerson.id];
              if (sourceStatus) {
                personStatuses[person.id] = sourceStatus;
              }
            }
          });

          return {
            id: generateId(),
            name: item.name,
            personStatuses,
            isGroupGear: item.isGroupGear,
            broughtByPersonId: item.broughtByPersonId,
            carriedByPersonId: item.carriedByPersonId,
            forPersonIds: item.forPersonIds,
            quantity: item.quantity,
            personQuantities: item.personQuantities ? { ...item.personQuantities } : undefined,
          };
        });

        if (existingCategory) {
          existingCategory.items = [...existingCategory.items, ...newItems];
        } else {
          categories.push({
            id: generateId(),
            name: activeCategory.name,
            items: newItems,
          });
        }

        return {
          ...trip,
          categories,
          lastModified: Date.now()
        };
      }
      return trip;
    }));

    setCopyListModalOpen(false);
    setCopyListDestinationTripId('');
    setToastMessage('Packing list copied.');
    setTimeout(() => setToastMessage(null), 2500);
  };

  const createTripCopy = (sourceTrip: Trip, name: string, isTemplate: boolean, resetTripDetails = true): Trip => {
    const personIds = new Map(sourceTrip.people.map(person => [person.id, generateId()]));
    const mapPersonId = (personId: string | undefined) => personId ? personIds.get(personId) || personId : undefined;
    const itemIds = new Map(sourceTrip.categories.flatMap(category => category.items.map(item => [item.id, generateId()] as const)));
    return normalizeTripCategories({
      ...sourceTrip,
      id: generateId(),
      name,
      people: sourceTrip.people.map(person => ({ ...person, id: personIds.get(person.id)! })),
      categories: sourceTrip.categories.map(category => ({
        ...category,
        id: generateId(),
        items: category.items.map(item => ({
          ...item,
          id: itemIds.get(item.id)!,
          ...remapPackedIn(item, id => itemIds.get(id), id => personIds.get(id)),
          personStatuses: {},
          broughtByPersonId: mapPersonId(item.broughtByPersonId),
          carriedByPersonId: mapPersonId(item.carriedByPersonId),
          forPersonIds: item.forPersonIds?.map(personId => mapPersonId(personId)!),
          personQuantities: item.personQuantities
            ? Object.fromEntries(Object.entries(item.personQuantities).map(([personId, quantity]) => [mapPersonId(personId), quantity]))
            : undefined,
          personCarriedBy: item.personCarriedBy
            ? Object.fromEntries(Object.entries(item.personCarriedBy).map(([personId, carrierId]) => [mapPersonId(personId), mapPersonId(carrierId)]))
            : undefined,
          personGearItems: item.personGearItems
            ? Object.fromEntries(Object.entries(item.personGearItems).map(([personId, details]) => [mapPersonId(personId), details]))
            : undefined,
        })),
      })),
      tags: [...(sourceTrip.tags || [])],
      isTemplate,
      // A copy is a new trip: it starts not completed and without the original's Strava posts.
      completed: false,
      startDate: resetTripDetails ? '' : sourceTrip.startDate || '',
      days: (sourceTrip.days || []).map(day => ({
        ...day,
        id: generateId(),
        activities: (day.activities || []).map(activity => ({ ...activity, id: generateId() })),
      })),
      debriefDiscussions: resetTripDetails ? [] : [...(sourceTrip.debriefDiscussions || [])],
      debriefStravaEmbeds: [],
      weatherStatus: resetTripDetails ? undefined : sourceTrip.weatherStatus,
      weatherData: resetTripDetails ? undefined : sourceTrip.weatherData,
      lastWeatherUpdate: resetTripDetails ? undefined : sourceTrip.lastWeatherUpdate,
      userId: user?.id,
      sharedWith: resetTripDetails ? [] : [...(sourceTrip.sharedWith || [])],
      // eslint-disable-next-line react-hooks/purity -- runs in an event handler, not during render
      lastModified: Date.now(),
    });
  };

  const saveCurrentTripAsTemplate = async () => {
    if (!currentTrip || !user || currentTrip.userId !== user.id) return;
    const templateName = (await promptDialog({
      title: 'Save as template',
      label: 'Template name',
      defaultValue: `${currentTrip.name} Template`,
      confirmLabel: 'Save Template',
    }))?.trim();
    if (!templateName) return;
    const template = createTripCopy(currentTrip, templateName, true);
    pendingChecklistCopiesRef.current.set(template.id, currentTrip.id);
    setTrips(previousTrips => [...previousTrips, template]);
    setToastMessage(`Saved “${templateName}” to Templates.`);
    setTimeout(() => setToastMessage(null), 2500);
  };

  const useTemplate = (template: Trip) => {
    const newTrip = createTripCopy(template, template.name, false);
    pendingChecklistCopiesRef.current.set(newTrip.id, template.id);
    setTrips(prev => [...prev, newTrip]);
    setCurrentTripId(newTrip.id);
    setView('trip-detail');
    setActiveTab('trip');
  };

  const editTemplate = (template: Trip) => {
    setAccessDeniedTrip(null);
    setCurrentTripId(template.id);
    setView('trip-detail');
    setActiveTab('trip');
  };

  const deleteTemplate = async (template: Trip) => {
    if (offlineMode) {
      void alertDialog('Set to online first', 'Deleting a template needs a connection. Tap Set to online, then try again.');
      return;
    }
    if (!await confirmDialog({ title: `Delete the template “${template.name}”?`, confirmLabel: 'Delete', danger: true })) return;
    const { error } = await supabase.from('trips').delete().eq('id', template.id);
    if (error) {
      console.error('Failed to delete template:', error);
      void alertDialog('Could not delete the template.', 'Check your connection and try again.');
      return;
    }
    setTrips(previousTrips => previousTrips.filter(trip => trip.id !== template.id));
  };

  const copyTrip = () => {
    if (!currentTrip) return;
    const newTrip = createTripCopy(currentTrip, `${currentTrip.name} (Copy)`, false, false);
    pendingChecklistCopiesRef.current.set(newTrip.id, currentTrip.id);
    setTrips(prev => [...prev, newTrip]);
    setCurrentTripId(newTrip.id);
    setView('trip-detail');
  };

  const deleteTrip = async () => {
    if (!currentTrip) return;
    if (offlineMode) {
      void alertDialog('Set to online first', 'Deleting a trip needs a connection. Tap Set to online, then try again.');
      return;
    }
    if (!await confirmDialog({
      title: `Delete “${currentTrip.name}”?`,
      message: 'This permanently deletes the trip for everyone it is shared with.',
      confirmLabel: 'Delete Trip',
      danger: true,
    })) return;

    const remainingTrips = trips.filter(t => t.id !== currentTripId);
    
    // Delete from Supabase first
    const { error } = await supabase.from('trips').delete().eq('id', currentTripId);
    if (error) {
      console.error('Failed to delete trip from Supabase:', error);
      void alertDialog('Could not delete the trip.', 'Check your connection and try again.');
      return;
    }

    setTrips(remainingTrips);

    if (remainingTrips.length > 0) {
      setCurrentTripId(remainingTrips[0].id);
    } else {
      createNewTrip('My New Adventure');
    }
  };

  const leaveTrip = async () => {
    // Removed userEmail from the validation line
    if (!currentTrip || !user?.id) return; 
    if (offlineMode) {
      void alertDialog('Set to online first', 'Leaving a trip needs a connection. Tap Set to online, then try again.');
      return;
    }
  
    const isActuallyOwner = user.id === currentTrip.userId;
    if (isActuallyOwner) {
      void alertDialog('You own this trip.', "Owners can't leave their own trip. Use Delete Trip instead.");
      return;
    }
  
    if (!await confirmDialog({
      title: `Leave “${currentTrip.name}”?`,
      message: 'The trip will disappear from your list. The owner can add you back.',
      confirmLabel: 'Leave Trip',
      danger: true,
    })) return;
  
    const remainingTrips = trips.filter(t => t.id !== currentTripId);
  
    console.log('Attempting to leave trip via RPC...');
    
    const { error: rpcError } = await supabase.rpc('leave_trip', {
      trip_id: currentTripId, 
    });
  
    if (rpcError) {
      console.warn('RPC leave_trip failed, attempting direct update fallback:', rpcError);
  
      const { error: updateError } = await supabase
        .from('trip_members')
        .delete()
        .eq('trip_id', currentTripId)
        .eq('user_id', user.id);
  
      if (updateError) {
        console.error('Both RPC and fallback update failed:', updateError);
        void alertDialog('Could not leave the trip.', 'Check your connection and try again.');
        return;
      }
    }
  
    setTrips(remainingTrips);
  
    if (remainingTrips.length > 0) {
      setCurrentTripId(remainingTrips[0].id);
    } else {
      createNewTrip('My New Adventure');
    }
  };

  const updateTripName = (name: string) => {
    updateCurrentTrip(trip => ({ ...trip, name, lastModified: Date.now() }));
  };

  const addCategory = async () => {
    const name = (await promptDialog({
      title: 'New packing list',
      label: 'List name',
      placeholder: 'e.g. Kitchen',
      confirmLabel: 'Add List',
    }))?.trim();
    if (!name) return;
    const newId = generateId();
    updateCurrentTrip(trip => ({
      ...trip,
      categories: [...trip.categories, { id: newId, name, items: [] }],
      lastModified: Date.now(),
    }));
    setActiveTab(newId);
  };

  const addDiscussion = () => {
    const author = getCurrentUsername(user);
    updateCurrentTrip(trip => ({
      ...trip,
      debriefDiscussions: [...(trip.debriefDiscussions || []), formatDiscussionString(author, '')],
      lastModified: Date.now(),
    }));
  };

  const updateDiscussion = (index: number, value: string) => {
    updateCurrentTrip(trip => {
      const discussions = [...(trip.debriefDiscussions || [])];
      const existing = parseDiscussionString(discussions[index] || '');
      discussions[index] = formatDiscussionString(existing.author, value);
      return {
        ...trip,
        debriefDiscussions: discussions,
        lastModified: Date.now(),
      };
    });
  };

  const deleteDiscussion = (index: number) => {
    updateCurrentTrip(trip => ({
      ...trip,
      debriefDiscussions: (trip.debriefDiscussions || []).filter((_, i) => i !== index),
      lastModified: Date.now(),
    }));
  };

  const addStrava = async () => {
    const input = await promptDialog({
      title: 'Add Strava activity',
      message: 'On Strava, open the activity, choose Share → Embed, and paste the code here. You can paste several at once.',
      label: 'Embed code',
      multiline: true,
      confirmLabel: 'Add',
    });
    if (!input) return;

    const embeds = parseStravaEmbeds(input);
    updateCurrentTrip(trip => ({
      ...trip,
      debriefStravaEmbeds: [...embeds, ...(trip.debriefStravaEmbeds || [])],
      // A Strava post means the trip happened; the header toggle can undo this.
      completed: embeds.length > 0 ? true : trip.completed,
      lastModified: Date.now(),
    }));
  };

  const toggleTripCompleted = () => {
    updateCurrentTrip(trip => ({
      ...trip,
      completed: !trip.completed,
      lastModified: Date.now(),
    }));
  };

  const removeStravaEmbed = (index: number) => {
    updateCurrentTrip(trip => ({
      ...trip,
      debriefStravaEmbeds: (trip.debriefStravaEmbeds || []).filter((_, i) => i !== index),
      lastModified: Date.now(),
    }));
  };

  const deleteCategory = async (id: string) => {
    const category = currentTrip?.categories.find(cat => cat.id === id);
    if (!category) return;
    if (!await confirmDialog({
      title: `Delete the “${category.name}” list?`,
      message: 'All of its items will be deleted too.',
      confirmLabel: 'Delete List',
      danger: true,
    })) return;
    updateCurrentTrip(trip => ({
      ...trip,
      categories: trip.categories.filter(cat => cat.id !== id),
      lastModified: Date.now(),
    }));
    setActiveTab('trip');
  };

  // Pass onlyTripId to refresh a single trip's day-by-day weather without
  // touching other trips or the dashboard forecasts.
  const refreshAllWeather = async (force = false, onlyTripId?: string) => {
    const today = getTodayString();
    const updatedTrips = await Promise.all(trips.map(async (trip) => {
      if (trip.isTemplate) return trip;
      if (onlyTripId && trip.id !== onlyTripId) return trip;
      // Check if cache is valid (less than an hour old AND same data)
      const isCacheValid = trip.lastWeatherUpdate && 
                           (Date.now() - trip.lastWeatherUpdate < 3600000) &&
                           trip.weatherData &&
                           Object.values(trip.weatherData).every((row, i) => 
                             row.date === getDayDate(trip.startDate || '', i) &&
                             row.location === (trip.days?.[i]?.location || '')
                           );

      if (!force && isCacheValid) {
        return trip;
      }

      if (!trip.startDate || !trip.days || trip.days.length === 0 || trip.days.some(d => d.location.trim() === '')) {
        return { ...trip, weatherStatus: 'Pending' as const, weatherData: {}, lastWeatherUpdate: Date.now() };
      }

      const weatherData: Record<number, WeatherRow> = {};
      let stormyCount = 0;

      for (let i = 0; i < trip.days.length; i += 1) {
        const day = trip.days[i];
        const date = getDayDate(trip.startDate, i);

        try {
          const weather = await fetchWeatherForDay(i, day.location, date);

          if (weather.error) {
            return { ...trip, weatherStatus: 'Pending' as const, weatherData: {}, lastWeatherUpdate: Date.now() };
          }

          weatherData[i] = weather;
          if (weather.summary !== 'Forecast unavailable for this date' && weather.summary !== 'Weather service unavailable') {
            if (isStormyWeatherCode(weather.weatherCode)) {
              stormyCount++;
            }
          }
        } catch {
          return { ...trip, weatherStatus: 'Pending' as const, weatherData: {}, lastWeatherUpdate: Date.now() };
        }
      }

      let status: 'Good' | 'Mild' | 'Bad' | 'Pending' | 'Too Far in the Future';
      const availableRows = Object.values(weatherData).filter((row) => row.summary !== 'Forecast unavailable for this date' && row.summary !== 'Weather service unavailable');
      if (availableRows.length === 0) {
        status = 'Too Far in the Future';
      } else if (stormyCount === 0) {
        status = 'Good';
      } else if (stormyCount === availableRows.length) {
        status = 'Bad';
      } else {
        status = 'Mild';
      }

      return { ...trip, weatherStatus: status, weatherData, lastWeatherUpdate: Date.now() };
    }));

    const refreshedTripsById = new Map(updatedTrips.map(trip => [trip.id, trip]));
    setTrips(currentTrips => currentTrips.map(currentTrip => {
      const refreshedTrip = refreshedTripsById.get(currentTrip.id);
      if (!refreshedTrip) return currentTrip;

      const currentDays = currentTrip.days || [];
      const refreshedDays = refreshedTrip.days || [];
      const weatherInputsUnchanged = currentTrip.startDate === refreshedTrip.startDate
        && currentDays.length === refreshedDays.length
        && currentDays.every((day, index) => day.location === refreshedDays[index].location);
      if (!weatherInputsUnchanged) return currentTrip;

      return {
        ...currentTrip,
        weatherStatus: refreshedTrip.weatherStatus,
        weatherData: refreshedTrip.weatherData,
        lastWeatherUpdate: refreshedTrip.lastWeatherUpdate,
      };
    }));

    if (onlyTripId) return updatedTrips;

    // Also fetch 7-day dashboard forecasts for all trips
    const newForecasts: Record<string, StartingDayForecast[]> = {};
    for (const trip of updatedTrips) {
      if (trip.isTemplate) continue;
      if (trip.days && trip.days.length > 0) {
        try {
          newForecasts[trip.id] = await fetchTripDashboardForecast(trip, today);
        } catch (err) {
          console.error('Failed to fetch dashboard forecast for trip', trip.id, err);
        }
      }
    }
    console.log('Dashboard load: forecast refresh completed for', Object.keys(newForecasts).length, 'trip(s).');
    setForecastData(newForecasts);
    return updatedTrips;
  };

  const fetchWeather = async () => {
    if (!currentTrip) return;
    // eslint-disable-next-line react-hooks/purity -- runs in an event handler, not during render
    const isCacheValid = currentTrip.lastWeatherUpdate && (Date.now() - currentTrip.lastWeatherUpdate < 3600000)
      && currentTrip.startDate
      && Object.values(currentTrip.weatherData || {}).every((row, i) =>
        row.date === getDayDate(currentTrip.startDate || '', i) &&
        row.location === (currentTrip.days?.[i]?.location || '')
      );

    if (isCacheValid && currentTrip.weatherData && Object.keys(currentTrip.weatherData).length > 0) {
      setWeatherRows(Object.values(currentTrip.weatherData).sort((a, b) => a.dayIndex - b.dayIndex));
      setWeatherError(null);
      return;
    }

    if (!currentTrip.startDate) {
      setWeatherRows([]);
      setWeatherError('Please set a Trip start date first.');
      return;
    }
    if (!currentTrip.days || currentTrip.days.length === 0) {
      setWeatherRows([]);
      setWeatherError('Add at least one trip day with a location to view weather.');
      return;
    }

    if (currentTrip.days.some(day => !day.location?.trim())) {
      setWeatherRows([]);
      setWeatherError('Add a location to every trip day to view weather.');
      return;
    }

    // Don't retry the same failed lookup over and over. A failed refresh
    // stores empty weather with a new lastWeatherUpdate, which would trigger
    // the weather effect again right away and loop.
    const attemptKey = [currentTrip.id, currentTrip.startDate, ...currentTrip.days.map(day => day.location)].join('|');
    const lastAttempt = lastWeatherAttemptRef.current;
    // eslint-disable-next-line react-hooks/purity -- runs in an event handler, not during render
    const attemptedAt = Date.now();
    if (lastAttempt && lastAttempt.key === attemptKey && attemptedAt - lastAttempt.at < WEATHER_RETRY_MS) {
      setWeatherRows([]);
      setWeatherError('Weather could not be loaded for this trip. Try again in a few minutes.');
      return;
    }
    lastWeatherAttemptRef.current = { key: attemptKey, at: attemptedAt };

    const refreshedTrips = await refreshAllWeather(true, currentTrip.id);
    const refreshedTrip = refreshedTrips.find(trip => trip.id === currentTrip.id);
    if (refreshedTrip?.weatherData) {
      const rows = Object.values(refreshedTrip.weatherData).sort((a, b) => a.dayIndex - b.dayIndex);
      const hasAvailableData = rows.some((row) => row.summary !== 'Forecast unavailable for this date' && row.summary !== 'Weather service unavailable');
      setWeatherRows(rows);
      setWeatherError(hasAvailableData ? null : 'Weather forecasts are not available yet for these trip dates.');
    } else {
      setWeatherRows([]);
      setWeatherError('Weather could not be loaded for this trip.');
    }
  };

  useEffect(() => {
    // On the Trip tab, wait until the day being edited is closed so typing a
    // location doesn't fetch weather on every keystroke.
    const showsWeather = activeTab === 'weather' || (activeTab === 'trip' && !currentTrip?.isTemplate && !editingDayId);
    if (!showsWeather) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetches weather when a tab that shows it opens
    fetchWeather();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, editingDayId, currentTrip?.isTemplate, currentTrip?.startDate, currentTrip?.days?.length, currentTrip?.days?.map(day => day.location).join('|'), currentTrip?.lastWeatherUpdate]);

  useEffect(() => {
    if (!user || isInitialLoad || view !== 'dashboard' || trips.length === 0) return;
    if (Object.keys(forecastData).length > 0) {
      console.log('Dashboard load: forecast data already available for', Object.keys(forecastData).length, 'trip(s).');
      return;
    }
    // Ask once per set of trips, so an empty result (e.g. the forecast
    // service is down) doesn't trigger another request in a loop.
    if (dashboardForecastRequestedRef.current === trips.length) return;
    dashboardForecastRequestedRef.current = trips.length;
    console.log('Dashboard load: requesting forecast data for dashboard view.');
    void refreshAllWeather(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshAllWeather is recreated every render; listing it would refetch in a loop
  }, [user, isInitialLoad, view, trips.length, forecastData]);

  if (isInitialLoad) {
    return (
      <div className="loading-screen">
        <div className="spinner"></div>
        <p>Loading Adventure...</p>
        {loadError && (
          <div className="error-box">
            <p><strong>Connection Error:</strong></p>
            <code>{loadError}</code>
            <button onClick={() => window.location.reload()}>Retry</button>
          </div>
        )}
      </div>
    );
  }

  if (!user && (guestTripStatus === 'idle' || guestTripStatus === 'loading')) {
    return (
      <div className="loading-screen">
        <div className="spinner"></div>
        <p>Loading Adventure...</p>
      </div>
    );
  }

  if (!user && (!isGuest || showGuestSignIn)) {
    return <AuthScreen />;
  }

  const openGearCloset = () => {
    setAccessDeniedTrip(null);
    setView('gear-closet');
  };

  const openSettings = () => {
    setAccessDeniedTrip(null);
    setCurrentTripId(null);
    setView('settings');
  };

  const openHelp = () => {
    setAccessDeniedTrip(null);
    setCurrentTripId(null);
    setView('help');
    window.scrollTo(0, 0);
  };

  const openTemplates = () => {
    setAccessDeniedTrip(null);
    setCurrentTripId(null);
    setView('templates');
  };

  const openChecklists = (checklistId: string | null = null, fromTripId: string | null = null) => {
    setAccessDeniedTrip(null);
    checklistOpenedFromListRef.current = false;
    setSelectedChecklistId(checklistId);
    setChecklistReturnTripId(fromTripId);
    setCurrentTripId(null);
    setView('checklists');
  };

  const openTripFromChecklists = (tripId: string) => {
    setAccessDeniedTrip(null);
    setCurrentTripId(tripId);
    setView('trip-detail');
    setActiveTab('checklists');
  };

  const globalNav = !user ? (
    <nav className="guest-nav" aria-label="Shared trip">
      <span className="guest-nav-brand">🏔️ AdventurePlanner</span>
      <span className="guest-nav-note">Anyone with this link can edit this trip.</span>
      <button type="button" className="guest-nav-signin" onClick={() => setShowGuestSignIn(true)}>Sign in</button>
    </nav>
  ) : (
    <GlobalNav
      view={view}
      isAccessDenied={Boolean(accessDeniedTrip)}
      userEmail={user.email}
      onOpenDashboard={navigateToDashboard}
      onOpenGearCloset={openGearCloset}
      onOpenTemplates={openTemplates}
      onOpenChecklists={() => openChecklists()}
      onOpenSettings={openSettings}
      onOpenHelp={openHelp}
      onSignOut={() => void signOut()}
      offlineMode={offlineMode}
      onToggleOffline={() => void (offlineMode ? setToOnline() : setForOffline())}
    />
  );

  if (user && view === 'templates') {
    return (
      <>
        {globalNav}
        <TemplatesView
          templates={trips.filter(trip => trip.isTemplate)}
          userId={user.id}
          onUseTemplate={useTemplate}
          onEditTemplate={editTemplate}
          onDeleteTemplate={deleteTemplate}
        />
        {toastMessage && <div className="app-toast" role="status">{toastMessage}</div>}
      </>
    );
  }

  if (user && view === 'checklists') {
    return (
      <>
        {globalNav}
        <ChecklistsView
          checklists={checklistsState.checklists}
          status={checklistsState.status}
          selectedId={selectedChecklistId}
          onSelect={(id) => {
            // "All checklists" after opening one from the list goes back in
            // history, so the phone's back button doesn't reopen it.
            if (id === null && checklistOpenedFromListRef.current && window.history.state?.checklistId) {
              checklistOpenedFromListRef.current = false;
              window.history.back();
              return;
            }
            checklistOpenedFromListRef.current = id !== null && selectedChecklistId === null;
            setSelectedChecklistId(id);
          }}
          createChecklist={checklistsState.createChecklist}
          updateChecklist={checklistsState.updateChecklist}
          removeChecklist={checklistsState.removeChecklist}
          trips={trips}
          onOpenTrip={openTripFromChecklists}
          returnTrip={trips.find(trip => trip.id === checklistReturnTripId) ?? null}
        />
        {toastMessage && <div className="app-toast" role="status">{toastMessage}</div>}
      </>
    );
  }

  if (user && view === 'help') {
    return (
      <>
        {globalNav}
        <HelpView />
      </>
    );
  }

  if (user && view === 'settings') {
    return (
      <>
        {globalNav}
        <SettingsView userEmail={user.email} onSignOut={() => void signOut()} />
        {toastMessage && <div className="app-toast" role="status">{toastMessage}</div>}
      </>
    );
  }

  if (user && view === 'gear-closet') {
    return (
      <>
        {globalNav}
        <GearClosetView
          items={gearCloset}
          onAddItem={addGearClosetItem}
          onUpdateItem={updateGearClosetItem}
          onDeleteItem={deleteGearClosetItem}
          onAddSampleItems={addSampleGearItems}
        />
        {toastMessage && (
          <div className="app-toast" role="status" aria-live="polite">
            {toastMessage}
          </div>
        )}
      </>
    );
  }

  if (user && view === 'dashboard') {
    return (
      <>
        {globalNav}
        <TripDashboard
          trips={trips.filter(trip => !trip.isTemplate)}
          filters={dashboardFilters}
          onFiltersChange={setDashboardFilters}
          onViewTrip={(id) => {
            setAccessDeniedTrip(null);
            setCurrentTripId(id);
            setView('trip-detail');
          }}
          onNewTrip={() => createNewTrip('New Trip')}
          onRefreshAllWeather={() => refreshAllWeather(true)}
          forecastData={forecastData}
          onOpenWeatherDetail={openWeatherDetail}
          onCopyTripLink={handleCopyTripLink}
          templateCount={trips.filter(trip => trip.isTemplate).length}
          onOpenTemplates={openTemplates}
        />
        {selectedWeatherDetail.isOpen && selectedWeatherDetail.row && (
          <div className="weather-detail-modal-backdrop" onClick={closeWeatherDetail}>
            <div className="weather-detail-modal" onClick={(e) => e.stopPropagation()}>
              <button type="button" className="weather-detail-close-btn" onClick={closeWeatherDetail} aria-label="Close weather details">×</button>
              <div className="weather-detail-header">
                <p className="weather-detail-trip-name">{selectedWeatherDetail.trip?.name || 'Trip weather'}</p>
                <h3>Weather details for {selectedWeatherDetail.row.date}</h3>
              </div>
              <p className="weather-detail-location">
                {selectedWeatherDetail.row.location}
                {hasForecast(selectedWeatherDetail.row) && selectedWeatherDetail.row.locationElevation != null
                  && ` · forecast at ${Math.round(selectedWeatherDetail.row.locationElevation * 3.28084).toLocaleString()} ft`}
              </p>
              {hasForecast(selectedWeatherDetail.row) ? (
                <DayForecastDetail row={selectedWeatherDetail.row} weatherLinks={selectedWeatherDetail.day?.weatherLinks} />
              ) : (
                <p className="weather-detail-location">Forecast not available yet for this date.</p>
              )}
            </div>
          </div>
        )}
        {toastMessage && (
          <div className="app-toast" role="status" aria-live="polite">
            {toastMessage}
          </div>
        )}
      </>
    );
  }

  if (user && accessDeniedTrip) {
    return (
      <div className="access-denied-page">
        {globalNav}
        <div className="access-denied-container">
          <div className="access-denied-card">
            <div className="access-denied-icon">🔒</div>
            <h2>Access Denied</h2>
            <p className="access-denied-lead">
              You do not have permission to view this trip.
            </p>
            <p className="access-denied-subtext">
              Only the trip creator and users added to the trip's shared list can access this link.
            </p>
            <div className="access-denied-details">
              <div className="detail-row">
                <span className="detail-label">Signed in as:</span>
                <span className="detail-value">{user.email || 'Unknown'}</span>
              </div>
              <div className="detail-row">
                <span className="detail-label">Trip ID:</span>
                <code className="detail-code">{accessDeniedTrip.id}</code>
              </div>
            </div>
            <div className="access-denied-notice">
              To view this trip, ask the creator to open their trip settings and add <strong>{user.email}</strong> to the shared list.
            </div>
            <div className="access-denied-actions">
              <button
                type="button"
                className="access-denied-primary-btn"
                onClick={navigateToDashboard}
              >
                ← Go to My Trips
              </button>
              <button
                type="button"
                className="access-denied-secondary-btn"
                onClick={async () => {
                  await signOut();
                  setUser(null);
                  setAccessDeniedTrip(null);
                }}
              >
                Sign In With Different Account
              </button>
            </div>
          </div>
        </div>
        {toastMessage && (
          <div className="app-toast" role="status" aria-live="polite">
            {toastMessage}
          </div>
        )}
      </div>
    );
  }

  if (!currentTrip) {
    return (
      <div className="access-denied-page">
        {globalNav}
        <div className="access-denied-container">
          <div className="access-denied-card">
            <div className="access-denied-icon">🧭</div>
            <h2>Trip Not Found</h2>
            <p className="access-denied-lead">
              The requested trip could not be found or has been removed.
            </p>
            <div className="access-denied-actions">
              <button
                type="button"
                className="access-denied-primary-btn"
                onClick={navigateToDashboard}
              >
                ← Return to Dashboard
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const tripDays = currentTrip.days || [];
  const tripStats = calculateTripStats(currentTrip);
  const activeCategory = currentTrip.categories.find(c => c.id === activeTab);

  const toggleVoiceQuestion = () => {
    if (isListening) {
      try { recognitionRef.current?.stop(); } catch { /* already stopped */ }
      setIsListening(false);
    } else {
      const SpeechRecognition = getSpeechRecognition();
      if (!SpeechRecognition) {
        void alertDialog('Voice input is not supported in this browser.', 'Try Chrome or Safari, or type your question instead.');
        return;
      }
      if (recognitionRef.current) {
        recognitionRef.current.start();
        setIsListening(true);
      } else {
        const rec = new SpeechRecognition();
        rec.lang = 'en-US';
        rec.interimResults = false;
        rec.maxAlternatives = 1;
        rec.onresult = (ev) => {
          const transcript = Array.from(ev.results).map(result => result[0].transcript).join(' ');
          setLastTranscript(transcript);
          setAskQuestion(transcript);
          void askTripQuestion(transcript);
        };
        rec.onend = () => setIsListening(false);
        rec.onerror = (e) => { console.error('Speech error', e); setIsListening(false); };
        recognitionRef.current = rec;
        rec.start();
        setIsListening(true);
      }
    }
  };

  const handlePrintAllTabs = () => {
    window.print();
  };

  const notPackedItems = currentTrip.categories.flatMap(category =>
    currentTrip.people.flatMap(person =>
      category.items
        .filter(item => {
          const status = item.personStatuses[person.id] || 'not-packed';
          return status !== 'fully-packed' && status !== 'in-car' && status !== 'not-bringing';
        })
        .map(item => ({
          category,
          person,
          item,
          status: item.personStatuses[person.id] || 'not-packed',
        }))
    )
  );

  return (
    <div className="app-container">
      {globalNav}
      <TripHeader
        navigateToDashboard={navigateToDashboard}
        openTemplates={openTemplates}
        currentTrip={currentTrip}
        setCurrentTripId={setCurrentTripId}
        trips={trips}
        updateTripName={updateTripName}
        toggleTripCompleted={toggleTripCompleted}
        tripStats={tripStats}
        setIsShareModalOpen={setIsShareModalOpen}
        handleCopyTripLink={handleCopyTripLink}
        copiedTripLink={copiedTripLink}
        tripMenuRef={tripMenuRef}
        closeTripMenu={closeTripMenu}
        createNewTrip={createNewTrip}
        copyTrip={copyTrip}
        user={user}
        isGuest={isGuest}
        saveCurrentTripAsTemplate={saveCurrentTripAsTemplate}
        handlePrintAllTabs={handlePrintAllTabs}
        resetTrip={resetTrip}
        deleteTrip={deleteTrip}
        leaveTrip={leaveTrip}
        setMyPackingPerson={setMyPackingPerson}
        removePerson={removePerson}
        addPerson={addPerson}
        askTripQuestion={askTripQuestion}
        askQuestion={askQuestion}
        setAskQuestion={setAskQuestion}
        isAsking={isAsking}
        isListening={isListening}
        toggleVoiceQuestion={toggleVoiceQuestion}
        lastTranscript={lastTranscript}
        askAnswer={askAnswer}
      />

      <TripTabsNav
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        currentTrip={currentTrip}
        addCategory={addCategory}
        notPackedCount={notPackedItems.length}
        showDebrief={!isGuest}
        showChecklists={Boolean(user)}
      />

      <main className="content">
        {activeTab === 'not-packed' ? (
          <NotPackedTab
            notPackedItems={notPackedItems}
            trip={currentTrip}
            currentUserId={user?.id}
            updateStatus={updateStatus}
            openList={setActiveTab}
          />
        ) : activeTab === 'debrief' && user ? (
          <DebriefTab
            addStrava={addStrava}
            addDiscussion={addDiscussion}
            currentTrip={currentTrip}
            user={user}
            deleteDiscussion={deleteDiscussion}
            updateDiscussion={updateDiscussion}
            removeStravaEmbed={removeStravaEmbed}
          />
        ) : activeTab === 'checklists' && user ? (
          <TripChecklistsTab
            key={currentTrip.id}
            trip={currentTrip}
            userId={user.id}
            myChecklists={checklistsState.checklists}
            createChecklist={checklistsState.createChecklist}
            onEditChecklist={(checklistId) => openChecklists(checklistId, currentTrip.id)}
            showToast={showToast}
          />
        ) : activeTab === 'weather' ? (
          <WeatherTab
            weatherError={weatherError}
            weatherRows={weatherRows}
            currentTrip={currentTrip}
            updateCurrentTrip={updateCurrentTrip}
          />
        ) : activeTab === 'caltopo' ? (
          <CaltopoTab
            caltopoLinkInput={caltopoLinkInput}
            handleCaltopoLinkChange={handleCaltopoLinkChange}
            caltopoUrlError={caltopoUrlError}
            currentTrip={currentTrip}
          />
        ) : activeTab === 'trip' ? (
          <TripTab
            currentTrip={currentTrip}
            weatherRows={weatherRows}
            updateStartDate={updateStartDate}
            removeTripTag={removeTripTag}
            addTripTag={addTripTag}
            tripTagInput={tripTagInput}
            setTripTagInput={setTripTagInput}
            addTripDay={addTripDay}
            draggedDayId={draggedDayId}
            dragOverDayId={dragOverDayId}
            setDragOverDayId={setDragOverDayId}
            reorderTripDays={reorderTripDays}
            setDraggedDayId={setDraggedDayId}
            setEditingDayId={setEditingDayId}
            deleteTripDay={deleteTripDay}
            editingDayId={editingDayId}
            updateTripDayLocation={updateTripDayLocation}
            setMapPickerDayId={setMapPickerDayId}
            updateCurrentTrip={updateCurrentTrip}
            addTripDayActivity={addTripDayActivity}
            promptForCustomActivityType={promptForCustomActivityType}
            updateTripDayActivity={updateTripDayActivity}
            deleteTripDayActivity={deleteTripDayActivity}
          />
        ) : activeCategory ? (
          <PackingListTab
            activeCategory={activeCategory}
            setCopyListModalOpen={setCopyListModalOpen}
            deleteCategory={deleteCategory}
            addItem={addItem}
            currentTrip={currentTrip}
            currentUserId={user?.id}
            gearCloset={gearCloset}
            toggleGroupGear={toggleGroupGear}
            setItemAssignment={setItemAssignment}
            toggleForPerson={toggleForPerson}
            deleteItem={deleteItem}
            updateStatus={updateStatus}
            setPersonCarriedBy={setPersonCarriedBy}
            setPackedIn={setPackedIn}
            updatePersonQuantity={updatePersonQuantity}
            setClosetPickerCategoryId={setClosetPickerCategoryId}
            setClosetPickerItemId={setClosetPickerItemId}
            setClosetPickerPersonId={setClosetPickerPersonId}
            setClosetPickerOpen={setClosetPickerOpen}
            togglePersonGearWeightType={togglePersonGearWeightType}
            removePersonGearLink={removePersonGearLink}
            bulkStatusValue={bulkStatusValue}
            setBulkStatusValue={setBulkStatusValue}
            setAllTabStatus={setAllTabStatus}
            resetTab={resetTab}
          />
        ) : null}
      </main>

      <PrintAllTabs
        currentTrip={currentTrip}
        tripDays={tripDays}
        weatherRows={weatherRows}
        notPackedItems={notPackedItems}
      />

      {isShareModalOpen && currentTrip && user && (
        <ShareModal
          tripId={currentTrip.id}
          sharedWith={currentTrip.sharedWith || []}
          isPublic={currentTrip.isPublic === true}
          onUpdateIsPublic={(isPublic) => updateCurrentTrip(trip => ({ ...trip, isPublic, lastModified: Date.now() }))}
          onClose={() => setIsShareModalOpen(false)}
          isOwner={user.id === currentTrip.userId}
          currentUserEmail={user.email || ''}
          onUpdateSharedWith={(newSharedWith) => {
            const userEmail = user.email?.toLowerCase();
            const wasRemoved = userEmail && !(newSharedWith.map(e => e.toLowerCase()).includes(userEmail));

            if (wasRemoved && user.id !== currentTrip.userId) {
              leaveTrip();
              setIsShareModalOpen(false);
            } else {
              updateCurrentTrip(trip => ({
                ...trip,
                sharedWith: newSharedWith.map(e => e.trim().toLowerCase()),
                lastModified: Date.now()
              }));
            }
          }}
        />
      )}
      <Analytics />
      {/* Copy List Modal */}
      {copyListModalOpen && (
        <div className="copy-modal-overlay" onClick={() => setCopyListModalOpen(false)}>
          <div className="copy-modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="copy-modal-header">
              <h2>Copy Packing List</h2>
              <button className="copy-modal-close" onClick={() => setCopyListModalOpen(false)}>×</button>
            </div>
            <div className="copy-modal-body">
              <p>Select a trip to copy the current packing list into:</p>
              <select
                value={copyListDestinationTripId}
                onChange={(e) => setCopyListDestinationTripId(e.target.value)}
                className="copy-list-select"
              >
                <option value="">Select destination trip...</option>
                {trips.filter(t => t.id !== currentTripId).map(t => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
              <div className="copy-list-actions">
                <button 
                  onClick={() => setCopyListModalOpen(false)}
                  className="copy-list-cancel-btn"
                >
                  Cancel
                </button>
                <button 
                  onClick={copyCurrentTabToTrip}
                  className="copy-list-confirm-btn"
                  disabled={!copyListDestinationTripId}
                >
                  Copy List
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {mapPickerDayId && currentTrip && (() => {
        const pickerDay = currentTrip.days?.find(d => d.id === mapPickerDayId);
        return pickerDay ? (
          <LocationMapPicker
            currentLocation={pickerDay.location}
            onConfirm={(coordStr) => {
              updateTripDayLocation(mapPickerDayId, coordStr);
              setMapPickerDayId(null);
            }}
            onClose={() => setMapPickerDayId(null)}
          />
        ) : null;
      })()}

      {closetPickerOpen && closetPickerCategoryId && currentTrip && (() => {
        const pickerCategory = currentTrip.categories.find(c => c.id === closetPickerCategoryId);
        const isLinkMode = !!closetPickerItemId;
        const pickerItem = isLinkMode
          ? pickerCategory?.items.find(i => i.id === closetPickerItemId)
          : null;
        const pickerPerson = isLinkMode && closetPickerPersonId
          ? currentTrip.people.find(p => p.id === closetPickerPersonId)
          : null;
        const closePicker = () => {
          setClosetPickerOpen(false);
          setClosetPickerCategoryId(null);
          setClosetPickerItemId(null);
          setClosetPickerPersonId(null);
        };
        return (
          <GearClosetModal
            isOpen={closetPickerOpen}
            onClose={closePicker}
            categoryName={pickerCategory?.name || 'Packing List'}
            existingItems={pickerCategory?.items || []}
            gearCloset={gearCloset}
            linkItemName={pickerItem?.name}
            linkPersonName={pickerPerson?.name}
            onSelectFromCloset={(gearItem) => {
              if (isLinkMode && closetPickerItemId && closetPickerPersonId) {
                linkItemFromCloset(closetPickerCategoryId, closetPickerItemId, closetPickerPersonId, gearItem);
                closePicker();
              } else {
                addItemFromCloset(closetPickerCategoryId, gearItem);
              }
            }}
            onAddNewCustomItem={(itemData, saveToCloset) => {
              addCustomItemToList(closetPickerCategoryId, itemData, saveToCloset);
            }}
          />
        );
      })()}

      {toastMessage && (
        <div className="app-toast" role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}

    </div>
  );
}

export default App;
