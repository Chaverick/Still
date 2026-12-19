import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { EdgeGlow } from './components/EdgeGlow';
import { PatternsView } from './components/PatternsView';
import { PauseSheet } from './components/PauseSheet';
import { PipWindowContent } from './components/PipWindowContent';
import { SettingsView } from './components/SettingsView';
import { TodayView } from './components/TodayView';
import { WhatWorksView } from './components/WhatWorksView';
import { usePictureInPicture } from './hooks/usePictureInPicture';
import { useStillSession, type RhythmTickSample } from './hooks/useStillSession';
import {
  initAnalytics,
  setAnalyticsSessionRunning,
  trackFeatureExplore,
} from './lib/analytics';
import { unlockAudio } from './lib/audio';
import { buildDailyStory } from './lib/patterns';
import {
  fireSessionPromptBanner,
  requestDesktopBannerPermission,
  setTabAlertVisual,
} from './lib/visualAlerts';
import {
  clearAllLocalData,
  createId,
  getEmptyBucket,
  getEmptyDay,
  getFiveMinSlotIndex,
  getIntroPreference,
  getLocalDateKey,
  loadBuckets,
  loadCalibration,
  loadDays,
  loadDismissedSummaryDate,
  loadEvents,
  loadNotes,
  loadSessionWasActive,
  loadSettings,
  mergeBackupPayload,
  mergeLegacySettings,
  saveBuckets,
  saveCalibration,
  saveDays,
  saveDismissedSummaryDate,
  saveEvents,
  saveNotes,
  saveSettings,
  setIntroDismissed,
  type StillBackupPayload,
} from './lib/storage';
import type {
  AwarenessEvent,
  CalmingTechniqueId,
  DaySummary,
  FaceTouchRegion,
  FalseAlarmReason,
  FiveMinBucket,
  NoteEntry,
  PostureCalibration,
  PostureState,
  ReliefMoveKind,
  SettingsSectionId,
  StillSettings,
  TabId,
  ThemeMode,
} from './types';

const FALSE_ALARM_WINDOW_MS = 15 * 60 * 1000;

function getInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('still:theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function hasPriorUserHistory(
  days: Record<string, DaySummary>,
  events: AwarenessEvent[],
  notes: NoteEntry[]
): boolean {
  const todayKey = getLocalDateKey();
  for (const [key, d] of Object.entries(days)) {
    const tracked = d.calmSeconds + d.standingSeconds + d.sittingSeconds;
    if (key < todayKey && (tracked > 0 || d.urgesRedirected > 0 || d.graceRecoveries > 0)) {
      return true;
    }
    if (tracked >= 60 || d.urgesRedirected > 0 || d.graceRecoveries > 0) {
      return true;
    }
  }
  return events.length > 0 || notes.length > 0;
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [activeTab, setActiveTab] = useState<TabId>('today');
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('camera');
  const [settings, setSettings] = useState<StillSettings>(loadSettings);
  const [calibration, setCalibration] = useState<PostureCalibration>(loadCalibration);
  const [days, setDays] = useState<Record<string, DaySummary>>(loadDays);
  const [buckets, setBuckets] = useState<Record<string, FiveMinBucket[]>>(loadBuckets);
  const [events, setEvents] = useState<AwarenessEvent[]>(loadEvents);
  const [notes, setNotes] = useState<NoteEntry[]>(loadNotes);
  const [dismissedSummaryDate, setDismissedSummaryDate] = useState<string>(loadDismissedSummaryDate);
  const [introDismissed, setIntroDismissedState] = useState<boolean>(() => {
    const pref = getIntroPreference();
    if (pref === 'dismissed') return true;
    if (pref === 'shown') return false;
    return hasPriorUserHistory(days, events, notes);
  });
  const [pipActive, setPipActive] = useState(false);
  const [pipWindowRef, setPipWindowRef] = useState<Window | null>(null);
  const [falseAlarmTimestamps, setFalseAlarmTimestamps] = useState<number[]>([]);

  const [pauseSheetState, setPauseSheetState] = useState<{
    open: boolean;
    isPreview: boolean;
  }>({ open: false, isPreview: false });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('still:theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const updateSettings = useCallback((patch: Partial<StillSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const updateCalibration = useCallback((patch: Partial<PostureCalibration>) => {
    setCalibration((prev) => {
      const next = { ...prev, ...patch };
      saveCalibration(next);
      return next;
    });
  }, []);

  const appendEvent = useCallback((ev: AwarenessEvent) => {
    setEvents((prev) => {
      const next = [ev, ...prev].slice(0, 500);
      saveEvents(next);
      return next;
    });
  }, []);

  const updateTodaySummary = useCallback((updater: (cur: DaySummary) => DaySummary) => {
    const dateKey = getLocalDateKey();
    setDays((prev) => {
      const current = prev[dateKey] ?? getEmptyDay(dateKey);
      const updated = updater(current);
      const next = { ...prev, [dateKey]: updated };
      saveDays(next);
      return next;
    });
  }, []);

  const updateCurrentBucket = useCallback(
    (updater: (cur: FiveMinBucket) => FiveMinBucket) => {
      const now = Date.now();
      const dateKey = getLocalDateKey(now);
      const slotIndex = getFiveMinSlotIndex(now);
      setBuckets((prev) => {
        const list = prev[dateKey] ? [...prev[dateKey]] : [];
        const idx = list.findIndex((b) => b.slotIndex === slotIndex);
        if (idx >= 0) {
          list[idx] = updater(list[idx]);
        } else {
          list.push(updater(getEmptyBucket(dateKey, slotIndex)));
        }
        const next = { ...prev, [dateKey]: list };
        saveBuckets(next);
        return next;
      });
    },
    []
  );

  const recordFalseAlarmMoment = useCallback(() => {
    const now = Date.now();
    setFalseAlarmTimestamps((prev) => [
      ...prev.filter((ts) => now - ts <= FALSE_ALARM_WINDOW_MS),
      now,
    ]);
  }, []);

  // 1-second silent rhythm tick -> updates DaySummary & current 5-minute bucket
  const handleRhythmSecond = useCallback(
    (sample: RhythmTickSample) => {
      const sec = Math.max(1, Math.min(180, Math.round(sample.elapsedSec ?? 1)));
      updateTodaySummary((cur) => ({
        ...cur,
        calmSeconds: cur.calmSeconds + sec,
        sittingSeconds:
          cur.sittingSeconds + (sample.trackPosture && sample.postureState === 'sitting' ? sec : 0),
        standingSeconds:
          cur.standingSeconds + (sample.trackPosture && sample.postureState === 'standing' ? sec : 0),
        restlessSeconds: cur.restlessSeconds + (sample.isRestless ? sec : 0),
        forwardLeanSeconds: cur.forwardLeanSeconds + (sample.isForwardLean ? sec : 0),
      }));

      updateCurrentBucket((b) => ({
        ...b,
        activeSeconds: b.activeSeconds + sec,
        sittingSeconds:
          b.sittingSeconds + (sample.trackPosture && sample.postureState === 'sitting' ? sec : 0),
        standingSeconds:
          b.standingSeconds + (sample.trackPosture && sample.postureState === 'standing' ? sec : 0),
        restlessnessSum: b.restlessnessSum + sample.restlessnessScore * sec,
        restlessnessSamples: b.restlessnessSamples + sec,
        peakRestlessness: Math.max(b.peakRestlessness, sample.restlessnessScore),
        forwardLeanSeconds: b.forwardLeanSeconds + (sample.isForwardLean ? sec : 0),
        shoulderTensionSum: b.shoulderTensionSum + sample.shoulderGuardPct * sec,
      }));
    },
    [updateCurrentBucket, updateTodaySummary]
  );

  // Silent face-touch detection (no alert, collated into DaySummary + 5-min bucket)
  const handleFaceTouchDetected = useCallback(
    (region: FaceTouchRegion) => {
      updateTodaySummary((cur) => ({
        ...cur,
        faceTouches: {
          ...cur.faceTouches,
          [region]: (cur.faceTouches[region] || 0) + 1,
        },
      }));
      updateCurrentBucket((b) => ({
        ...b,
        faceTouches: {
          ...b.faceTouches,
          [region]: (b.faceTouches[region] || 0) + 1,
        },
      }));
    },
    [updateCurrentBucket, updateTodaySummary]
  );

  // Silent cervical/shoulder comfort-adjustment detection (no alert!)
  const handleReliefMoveDetected = useCallback(
    (kind: ReliefMoveKind) => {
      updateTodaySummary((cur) => ({
        ...cur,
        shoulderRolls: cur.shoulderRolls + (kind === 'shoulderRoll' ? 1 : 0),
        neckTilts: cur.neckTilts + (kind === 'neckTilt' ? 1 : 0),
        backShifts: cur.backShifts + (kind === 'backShift' ? 1 : 0),
        neckRubs: cur.neckRubs + (kind === 'neckRub' ? 1 : 0),
      }));
      updateCurrentBucket((b) => ({
        ...b,
        reliefMoves: b.reliefMoves + 1,
        shoulderRolls: b.shoulderRolls + (kind === 'shoulderRoll' ? 1 : 0),
        neckTilts: b.neckTilts + (kind === 'neckTilt' ? 1 : 0),
        backShifts: b.backShifts + (kind === 'backShift' ? 1 : 0),
        neckRubs: b.neckRubs + (kind === 'neckRub' ? 1 : 0),
      }));
    },
    [updateCurrentBucket, updateTodaySummary]
  );

  const handlePostureSwitched = useCallback(
    (_next: PostureState, _source: 'auto' | 'manual') => {
      updateTodaySummary((cur) => ({
        ...cur,
        postureSwitches: cur.postureSwitches + 1,
      }));
    },
    [updateTodaySummary]
  );

  const handleStage1AutoCaught = useCallback(() => {
    const id = createId();
    const dateKey = getLocalDateKey();
    updateTodaySummary((cur) => ({
      ...cur,
      urgesRedirected: cur.urgesRedirected + 1,
    }));
    updateCurrentBucket((b) => ({
      ...b,
      browUrges: b.browUrges + 1,
    }));
    appendEvent({
      id,
      timestamp: Date.now(),
      dateKey,
      kind: 'redirect-stage1',
    });
    return id;
  }, [appendEvent, updateCurrentBucket, updateTodaySummary]);

  const handleStage2Triggered = useCallback(() => {
    setPauseSheetState({ open: true, isPreview: false });
  }, []);

  const session = useStillSession({
    settings,
    calibration,
    onUpdateCalibration: updateCalibration,
    onRhythmSecond: handleRhythmSecond,
    onFaceTouchDetected: handleFaceTouchDetected,
    onReliefMoveDetected: handleReliefMoveDetected,
    onPostureSwitched: handlePostureSwitched,
    onStage1AutoCaught: handleStage1AutoCaught,
    onStage2Triggered: handleStage2Triggered,
    pauseSheetOpen: pauseSheetState.open,
    pipActive,
    pipWindow: pipWindowRef,
  });

  const todayKey = getLocalDateKey();
  const today = days[todayKey] ?? getEmptyDay(todayKey);

  // Build Yesterday's (or most recent prior day's) Morning Summary Card starting the next day!
  const morningStory = useMemo(() => {
    if (dismissedSummaryDate === todayKey) return null;
    const priorKeys = Object.keys(days)
      .filter((k) => {
        if (k >= todayKey) return false;
        const d = days[k];
        return d && (d.calmSeconds >= 10 * 60 || d.sittingSeconds + d.standingSeconds >= 10 * 60);
      })
      .sort((a, b) => (a < b ? 1 : -1));
    if (priorKeys.length === 0) return null;
    const targetKey = priorKeys[0];
    const story = buildDailyStory(
      targetKey,
      days[targetKey],
      buckets[targetKey] ?? [],
      settings.restlessnessThreshold
    );
    return story.hasEnoughData ? story : null;
  }, [buckets, days, dismissedSummaryDate, settings.restlessnessThreshold, todayKey]);

  const handleDismissMorningStory = useCallback(() => {
    setDismissedSummaryDate(todayKey);
    saveDismissedSummaryDate(todayKey);
  }, [todayKey]);

  const handleSelectCamera = useCallback(
    (deviceId: string) => {
      updateSettings({ selectedCameraId: deviceId });
      if (session.status === 'running') {
        void session.switchCamera(deviceId);
      }
    },
    [session, updateSettings]
  );

  const handleCompleteCalmingReset = useCallback(
    (techniqueId: CalmingTechniqueId) => {
      session.markCalmingCompleted();
      updateTodaySummary((cur) => ({
        ...cur,
        calmingResetsUsed: cur.calmingResetsUsed + 1,
      }));
      updateCurrentBucket((b) => ({
        ...b,
        calmingResets: b.calmingResets + 1,
      }));
      appendEvent({
        id: createId(),
        timestamp: Date.now(),
        dateKey: getLocalDateKey(),
        kind: 'calming-reset',
        responseId: techniqueId,
      });
      session.showWhisper('Calming reset noted · take your time returning', undefined, 4000);
    },
    [appendEvent, session, updateCurrentBucket, updateTodaySummary]
  );

  const pip = usePictureInPicture(
    {
      theme,
      userName: settings.userName,
      autoPipOnTabSwitch: settings.autoPipOnTabSwitch,
      status: session.status,
      calmSeconds: today.calmSeconds,
      urgesRedirected: today.urgesRedirected,
      handInZone: Boolean(session.frameGeometry?.handInZone),
      stage1Glow: session.edgeGlowActive,
      stage2AlertOpen: pauseSheetState.open,
      faceState: session.diagnostics.faceState,
      sideAngle: session.diagnostics.sideAngle,
      cameraState: session.diagnostics.cameraState,
      cameraStalled: session.diagnostics.cameraStalled,
      detectCount: session.diagnostics.detectCount,
      handsCount: session.diagnostics.handsCount,
      fps: session.diagnostics.fps,
      dwellSec: session.dwellSec,
      stage2DwellSec: settings.stage2DwellSec,
      workContext: settings.workContext,
      postureState: session.rhythm.postureState,
      boutSeconds: session.rhythm.boutSeconds,
      sitWindowMinutes: settings.sitWindowMinutes,
      standWindowMinutes: settings.standWindowMinutes,
      restlessnessScore: session.rhythm.restlessnessScore,
      restlessnessLevel: session.rhythm.restlessnessLevel,
    },
    session.videoRef
  );

  useEffect(() => {
    setPipActive(pip.pipActive);
    setPipWindowRef(pip.pipWindow);
  }, [pip.pipActive, pip.pipWindow]);

  useEffect(() => {
    const v = session.videoRef.current;
    if (v) {
      v.setAttribute('webkit-playsinline', 'true');
      v.setAttribute('playsinline', 'true');
    }
    const pv = pip.pipVideoRef.current;
    if (pv) {
      pv.setAttribute('webkit-playsinline', 'true');
      pv.setAttribute('playsinline', 'true');
    }
  }, [session.videoRef, pip.pipVideoRef]);

  const handleTagFalseAlarm = useCallback(
    (reason: FalseAlarmReason, eventId?: string) => {
      const labelMap: Record<FalseAlarmReason, string> = {
        'hands-on-desk': 'Hands on desk',
        'eye-scratch': 'Eye scratch',
        drinking: 'Drinking',
        ear: 'Ear touch',
        other: 'Other',
      };
      const outcomeMap = {
        'hands-on-desk': 'fp-hands-on-desk',
        'eye-scratch': 'fp-eye-scratch',
        drinking: 'fp-drinking',
        ear: 'fp-ear',
        other: 'fp-other',
      } as const;
      const tagLabel = labelMap[reason];
      setEvents((prev) => {
        const idx = eventId
          ? prev.findIndex((e) => e.id === eventId)
          : prev.findIndex((e) => e.kind === 'false-alarm');
        if (idx < 0) return prev;
        const next = [...prev];
        next[idx] = { ...next[idx], tag: tagLabel };
        saveEvents(next);
        return next;
      });
      session.relabelPoseSample(eventId, outcomeMap[reason]);
      session.logFalseAlarmTelemetry('quick-tag', reason);
      session.showWhisper(`Tagged as ${tagLabel} · saved for future tuning`, undefined, 3200);
    },
    [session]
  );

  const handleCancelStage1FalseAlarm = useCallback(() => {
    const evId = createId();
    session.recordPoseSample('fp-unlabeled', evId);
    session.logFalseAlarmTelemetry('stage1');
    session.cancelStage1FalseAlarm(evId);
    recordFalseAlarmMoment();
    updateTodaySummary((cur) => ({
      ...cur,
      falseAlarms: cur.falseAlarms + 1,
    }));
    appendEvent({
      id: evId,
      timestamp: Date.now(),
      dateKey: getLocalDateKey(),
      kind: 'false-alarm',
    });
  }, [appendEvent, recordFalseAlarmMoment, session, updateTodaySummary]);

  const handleUndoAutoCatchAsFalseAlarm = useCallback(
    (eventId: string) => {
      const dateKey = getLocalDateKey();
      const faId = createId();
      setEvents((prev) => {
        const next = prev.filter((e) => e.id !== eventId);
        saveEvents(next);
        return next;
      });
      updateTodaySummary((cur) => ({
        ...cur,
        urgesRedirected: Math.max(0, cur.urgesRedirected - 1),
        falseAlarms: cur.falseAlarms + 1,
      }));
      appendEvent({
        id: faId,
        timestamp: Date.now(),
        dateKey,
        kind: 'false-alarm',
      });
      recordFalseAlarmMoment();
      session.relabelPoseSample(eventId, 'fp-unlabeled');
      session.logFalseAlarmTelemetry('undo-autocatch');
      session.dismissWhisper();
      session.showWhisper('Undone · false alarm noted', undefined, 6800, eventId);
    },
    [appendEvent, recordFalseAlarmMoment, session, updateTodaySummary]
  );

  const handlePauseAutoCatch = useCallback(
    (responseId: string) => {
      const wasPreview = pauseSheetState.isPreview;
      setPauseSheetState({ open: false, isPreview: false });
      session.resetDwellState();
      if (!wasPreview) {
        const dateKey = getLocalDateKey();
        const evId = createId();
        session.recordPoseSample('real-stage2', evId);
        updateTodaySummary((cur) => ({
          ...cur,
          urgesRedirected: cur.urgesRedirected + 1,
        }));
        updateCurrentBucket((b) => ({
          ...b,
          browUrges: b.browUrges + 1,
        }));
        appendEvent({
          id: evId,
          timestamp: Date.now(),
          dateKey,
          kind: 'redirect-stage2',
          responseId,
        });
        session.showWhisper('Urge redirected · calm time continues', undefined, 4500);
      } else {
        session.showWhisper('Pause sheet preview complete', undefined, 3000);
      }
    },
    [appendEvent, pauseSheetState.isPreview, session, updateCurrentBucket, updateTodaySummary]
  );

  const handlePauseGraceRecovery = useCallback(
    (tag?: string) => {
      const wasPreview = pauseSheetState.isPreview;
      setPauseSheetState({ open: false, isPreview: false });
      session.resetDwellState();
      if (!wasPreview) {
        const dateKey = getLocalDateKey();
        const evId = createId();
        session.recordPoseSample('real-grace', evId);
        updateTodaySummary((cur) => ({
          ...cur,
          graceRecoveries: cur.graceRecoveries + 1,
        }));
        updateCurrentBucket((b) => ({
          ...b,
          browUrges: b.browUrges + 1,
        }));
        appendEvent({
          id: evId,
          timestamp: Date.now(),
          dateKey,
          kind: 'grace',
          tag,
        });
        session.showWhisper('Grace recovery noted · continuing gently', undefined, 4500);
      } else {
        session.showWhisper('Grace recovery previewed (not logged)', undefined, 3000);
      }
    },
    [appendEvent, pauseSheetState.isPreview, session, updateCurrentBucket, updateTodaySummary]
  );

  const handlePauseFalseAlarm = useCallback(() => {
    const wasPreview = pauseSheetState.isPreview;
    setPauseSheetState({ open: false, isPreview: false });
    session.resetDwellState(10_000);
    if (!wasPreview) {
      const dateKey = getLocalDateKey();
      const faId = createId();
      session.recordPoseSample('fp-unlabeled', faId);
      updateTodaySummary((cur) => ({
        ...cur,
        falseAlarms: cur.falseAlarms + 1,
      }));
      appendEvent({
        id: faId,
        timestamp: Date.now(),
        dateKey,
        kind: 'false-alarm',
      });
      recordFalseAlarmMoment();
      session.logFalseAlarmTelemetry('stage2');
      session.showWhisper('False alarm noted', undefined, 6800, faId);
    }
  }, [appendEvent, pauseSheetState.isPreview, recordFalseAlarmMoment, session, updateTodaySummary]);

  const handleTuneAddDwell = useCallback(() => {
    const next1 = Math.min(2.5, Number((settings.stage1DwellSec + 0.2).toFixed(1)));
    const next2 = Math.min(
      4.5,
      Math.max(Number((settings.stage2DwellSec + 0.2).toFixed(1)), Number((next1 + 0.6).toFixed(1)))
    );
    updateSettings({ stage1DwellSec: next1, stage2DwellSec: next2 });
    setFalseAlarmTimestamps([]);
    session.showWhisper(`Dwell nudged to ${next1.toFixed(1)}s / ${next2.toFixed(1)}s`, undefined, 4000);
  }, [session, settings.stage1DwellSec, settings.stage2DwellSec, updateSettings]);

  const handleTuneTightenZone = useCallback(() => {
    const nextZone = Math.max(0.65, Number((settings.zoneScale - 0.1).toFixed(2)));
    updateSettings({ zoneScale: nextZone });
    setFalseAlarmTimestamps([]);
    session.showWhisper(`Watched zone tightened to ${Math.round(nextZone * 100)}%`, undefined, 4000);
  }, [session, settings.zoneScale, updateSettings]);

  const handleTuneEnablePinch = useCallback(() => {
    updateSettings({ pinchFilterEnabled: true });
    setFalseAlarmTimestamps([]);
    session.showWhisper('Pinch-posture filter enabled · ignores open-palm scratches', undefined, 4500);
  }, [session, settings.pinchFilterEnabled, updateSettings]);

  const handleAdjustStage1Dwell = useCallback(
    (delta: number) => {
      const next1 = Math.max(0.6, Math.min(2.5, Number((settings.stage1DwellSec + delta).toFixed(1))));
      const next2 = Math.min(
        4.5,
        Math.max(Number((settings.stage2DwellSec + delta).toFixed(1)), Number((next1 + 0.6).toFixed(1)))
      );
      updateSettings({ stage1DwellSec: next1, stage2DwellSec: next2 });
    },
    [settings.stage1DwellSec, settings.stage2DwellSec, updateSettings]
  );

  const handleAdjustZoneScale = useCallback(
    (delta: number) => {
      const nextZone = Math.max(0.65, Math.min(1.45, Number((settings.zoneScale + delta).toFixed(2))));
      updateSettings({ zoneScale: nextZone });
    },
    [settings.zoneScale, updateSettings]
  );

  const handleTogglePinchFilter = useCallback(() => {
    updateSettings({ pinchFilterEnabled: !settings.pinchFilterEnabled });
  }, [settings.pinchFilterEnabled, updateSettings]);

  const handleDismissFalseAlarmNudge = useCallback(() => {
    setFalseAlarmTimestamps([]);
  }, []);

  const handleWelcomeCalm = useCallback(
    (addAwayMinutes: boolean) => {
      const mins = session.welcomeBack?.awayMinutes ?? 5;
      if (addAwayMinutes) {
        updateTodaySummary((cur) => ({
          ...cur,
          calmSeconds: cur.calmSeconds + mins * 60,
        }));
      }
      appendEvent({
        id: createId(),
        timestamp: Date.now(),
        dateKey: getLocalDateKey(),
        kind: 'welcome-back-calm',
        note: `Returned calm after ${mins}m away`,
      });
      session.dismissWelcomeBack();
      session.showWhisper(`Welcome back · +${mins}m added to calm time`, undefined, 4500);
    },
    [appendEvent, session, updateTodaySummary]
  );

  const handleAddNote = useCallback((text: string, tags: string[]) => {
    const entry: NoteEntry = {
      id: createId(),
      timestamp: Date.now(),
      dateKey: getLocalDateKey(),
      text,
      tags,
    };
    setNotes((prev) => {
      const next = [entry, ...prev];
      saveNotes(next);
      return next;
    });
  }, []);

  const handleDeleteNote = useCallback((id: string) => {
    setNotes((prev) => {
      const next = prev.filter((n) => n.id !== id);
      saveNotes(next);
      return next;
    });
  }, []);

  const handleExportData = useCallback(() => {
    const payload = {
      exportedAt: new Date().toISOString(),
      settings,
      days,
      buckets,
      events,
      notes,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `still-backup-${getLocalDateKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [buckets, days, events, notes, settings]);

  const applyIncomingBackup = useCallback(
    (payload: StillBackupPayload) => {
      const merged = mergeBackupPayload({ days, events, notes, buckets }, payload);
      setDays(merged.days);
      setEvents(merged.events);
      setNotes(merged.notes);
      setBuckets(merged.buckets);
      saveDays(merged.days);
      saveEvents(merged.events);
      saveNotes(merged.notes);
      saveBuckets(merged.buckets);

      if (payload.settings) {
        const nextSettings = mergeLegacySettings(settings, payload.settings);
        setSettings(nextSettings);
        saveSettings(nextSettings);
      }
      if (payload.theme === 'light' || payload.theme === 'dark') {
        setTheme(payload.theme);
      }
      if (getIntroPreference() === null && hasPriorUserHistory(merged.days, merged.events, merged.notes)) {
        setIntroDismissedState(true);
      }

      session.showWhisper(
        merged.addedDays > 0
          ? `Imported & merged ${merged.addedDays} new ${merged.addedDays === 1 ? 'day' : 'days'} (plus settings)`
          : 'Backup & settings merged with your local history',
        undefined,
        4500
      );
    },
    [buckets, days, events, notes, session, settings]
  );

  const handleImportFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result)) as StillBackupPayload;
          applyIncomingBackup(parsed);
        } catch {
          session.showWhisper('Could not read that JSON backup file', undefined, 4500);
        }
      };
      reader.readAsText(file);
    },
    [applyIncomingBackup, session]
  );

  const handleClearData = useCallback(() => {
    clearAllLocalData();
    setDays({});
    setBuckets({});
    setEvents([]);
    setNotes([]);
    setDismissedSummaryDate('');
    setFalseAlarmTimestamps([]);
    session.showWhisper('Local history cleared', undefined, 3500);
  }, [session]);

  const totalCalmSeconds = useMemo(
    () => Object.values(days).reduce((acc, d) => acc + d.calmSeconds, 0),
    [days]
  );

  const handleOpenCameraSetup = useCallback(() => {
    setSettingsSection('camera');
    setActiveTab('settings');
  }, []);

  const handleToggleDesktopBanner = useCallback(async () => {
    if (settings.desktopVisualBanner) {
      updateSettings({ desktopVisualBanner: false });
      return;
    }
    const perm = await requestDesktopBannerPermission();
    if (perm === 'granted') {
      updateSettings({ desktopVisualBanner: true });
      fireSessionPromptBanner({
        title: 'Still notifications active',
        body: 'Sample banner — gentle cues and morning wake prompts will appear right here.',
        tag: 'still-test-banner',
        durationMs: 6500,
      });
      session.showWhisper('Mac desktop banners enabled · sample notification sent', undefined, 4200);
    } else if (perm === 'denied' || perm === 'default') {
      updateSettings({ desktopVisualBanner: false });
      session.showWhisper(
        'Allow Notifications for chaverick.github.io: click the sliders icon left of the Chrome URL bar → Notifications → Allow',
        undefined,
        7500
      );
    } else {
      updateSettings({ desktopVisualBanner: false });
      session.showWhisper('Desktop banners are not supported in this browser', undefined, 3800);
    }
  }, [session, settings.desktopVisualBanner, updateSettings]);

  // Privacy-first anonymous visit funnel (Visits → Explorers → Good 2m+ → Retained)
  useEffect(() => initAnalytics('still'), []);

  useEffect(() => {
    setAnalyticsSessionRunning(session.status === 'running');
  }, [session.status]);

  useEffect(() => {
    if (activeTab !== 'today') trackFeatureExplore(`tab:${activeTab}`);
  }, [activeTab]);

  useEffect(() => {
    if (activeTab === 'settings' && settingsSection !== 'camera') {
      trackFeatureExplore(`settings:${settingsSection}`);
    }
  }, [activeTab, settingsSection]);

  useEffect(() => {
    if (pipActive) trackFeatureExplore('pip');
  }, [pipActive]);

  useEffect(() => {
    if (session.inMeetingMode) trackFeatureExplore('meeting');
  }, [session.inMeetingMode]);

  // Keep latest session status & start callback in refs for wake/load auto-start
  const sessionStatusRef = useRef(session.status);
  sessionStatusRef.current = session.status;
  const startForWakeRef = useRef<() => void>(() => {});
  startForWakeRef.current = () => {
    void session.startSession();
  };
  const autoStartAttemptedRef = useRef(false);

  // Auto-start on browser load / tab restore when camera permission is already granted
  // (or fire a 1-click macOS notification prompt if permission/background blocks auto-start).
  useEffect(() => {
    if (autoStartAttemptedRef.current) return;
    autoStartAttemptedRef.current = true;
    if (!settings.autoResumeOnWake) return;

    const returningUser =
      loadSessionWasActive() || totalCalmSeconds > 0 || Object.keys(days).length > 0;
    if (!returningUser) return;

    let cancelled = false;
    let confirmTimer: number | null = null;

    const timer = window.setTimeout(async () => {
      if (cancelled || sessionStatusRef.current !== 'idle') return;
      let camPerm: PermissionState | 'unknown' = 'unknown';
      try {
        if (navigator.permissions?.query) {
          const res = await navigator.permissions.query({
            name: 'camera' as PermissionName,
          });
          camPerm = res.state;
        }
      } catch {
        // Safari/unsupported permissions query
      }

      if (cancelled || sessionStatusRef.current !== 'idle') return;

      if (camPerm === 'granted') {
        startForWakeRef.current();
        confirmTimer = window.setTimeout(() => {
          if (cancelled) return;
          if (sessionStatusRef.current === 'running') {
            fireSessionPromptBanner({
              title: 'Still started automatically',
              body: 'Watching locally in the background. Click anytime to open or enable chimes.',
              tag: 'still-auto-started',
              durationMs: 6500,
              onClick: () => unlockAudio(),
            });
          } else if (sessionStatusRef.current === 'idle') {
            fireSessionPromptBanner({
              title: 'Start Still?',
              body: 'Click this notification to start watching for today.',
              tag: 'still-wake-prompt',
              requireInteraction: true,
              onClick: () => {
                unlockAudio();
                startForWakeRef.current();
              },
            });
          }
        }, 3000);
      } else {
        fireSessionPromptBanner({
          title: 'Start Still?',
          body: 'Click this notification to start watching for today.',
          tag: 'still-wake-prompt',
          requireInteraction: true,
          onClick: () => {
            unlockAudio();
            startForWakeRef.current();
          },
        });
      }
    }, 1200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (confirmTimer !== null) window.clearTimeout(confirmTimer);
    };
    // Run once on initial mount with initial persisted state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Idle overnight / Mac-wake watcher: if the tab stays open in idle overnight or through a 15m+ sleep,
  // auto-start (if it wasn't explicitly paused) or pop a 1-click macOS "Good morning — start Still?" prompt!
  useEffect(() => {
    if (session.status !== 'idle' || !settings.autoResumeOnWake) return;
    let lastTickMs = Date.now();
    let lastDayKey = getLocalDateKey();

    const checkWake = async () => {
      const now = Date.now();
      const elapsedMs = now - lastTickMs;
      const dayNow = getLocalDateKey(now);
      const wokeFromSleep = elapsedMs >= 15 * 60 * 1000;
      const newDay = dayNow !== lastDayKey;
      lastTickMs = now;
      lastDayKey = dayNow;

      if ((!wokeFromSleep && !newDay) || sessionStatusRef.current !== 'idle') return;

      let camGranted = false;
      try {
        if (navigator.permissions?.query) {
          const res = await navigator.permissions.query({
            name: 'camera' as PermissionName,
          });
          camGranted = res.state === 'granted';
        }
      } catch {
        // ignore
      }

      if (sessionStatusRef.current !== 'idle') return;

      if (loadSessionWasActive() && camGranted) {
        startForWakeRef.current();
        fireSessionPromptBanner({
          title: 'Still started automatically',
          body: 'Welcome back — watching locally in the background.',
          tag: 'still-auto-started',
          durationMs: 6500,
          onClick: () => unlockAudio(),
        });
      } else {
        fireSessionPromptBanner({
          title: newDay ? 'Good morning — start Still?' : 'Welcome back — start Still?',
          body: 'Click this notification to start watching for today.',
          tag: 'still-wake-prompt',
          requireInteraction: true,
          onClick: () => {
            unlockAudio();
            startForWakeRef.current();
          },
        });
      }
    };

    const id = window.setInterval(() => {
      void checkWake();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [session.status, settings.autoResumeOnWake]);

  // Unlock Web Audio automatically on the first interaction after a zero-click auto-start
  useEffect(() => {
    if (session.status !== 'running') return;
    const unlockOnce = () => unlockAudio();
    window.addEventListener('pointerdown', unlockOnce, { once: true, passive: true });
    window.addEventListener('keydown', unlockOnce, { once: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
    };
  }, [session.status]);

  // Glowing amber tab favicon & title beacon (works even when Mac audio is muted!)
  useEffect(() => {
    const isAlert = pauseSheetState.open || session.edgeGlowActive;
    const stage = pauseSheetState.open ? 'stage2' : 'stage1';
    setTabAlertVisual(isAlert, stage, pipWindowRef);
    return () => {
      if (isAlert) setTabAlertVisual(false, 'stage1', pipWindowRef);
    };
  }, [pauseSheetState.open, session.edgeGlowActive, pipWindowRef]);

  const glowIntensity = pauseSheetState.open
    ? 'prominent'
    : session.edgeGlowActive
      ? 'gentle'
      : 'none';

  const glowProgress = pauseSheetState.open
    ? 1
    : Math.min(1, session.dwellSec / Math.max(0.5, settings.stage2DwellSec));

  return (
    <div className="app-shell">
      <EdgeGlow intensity={glowIntensity} progress={glowProgress} />

      <video
        ref={session.videoRef}
        className="safari-live-video"
        autoPlay
        playsInline
        muted
        aria-hidden="true"
      />
      <video
        ref={session.secondaryVideoRef}
        className="safari-live-video"
        autoPlay
        playsInline
        muted
        aria-hidden="true"
      />

      <canvas
        ref={pip.canvasRef}
        width={480}
        height={280}
        className="safari-live-video"
        aria-hidden="true"
      />
      <video
        ref={pip.pipVideoRef}
        className="pip-source-video"
        autoPlay
        playsInline
        muted
        aria-hidden="true"
      />

      {pip.pipContainer &&
        createPortal(
          <PipWindowContent
            userName={settings.userName}
            status={session.status}
            calmSeconds={today.calmSeconds}
            urgesRedirected={today.urgesRedirected}
            handInZone={Boolean(session.frameGeometry?.handInZone)}
            stage1Glow={session.edgeGlowActive}
            stage1AutoCatchActive={Boolean(session.stage1AutoCatch)}
            stage2AlertOpen={pauseSheetState.open}
            faceState={session.diagnostics.faceState}
            sideAngle={session.diagnostics.sideAngle}
            cameraState={session.diagnostics.cameraState}
            cameraStalled={session.diagnostics.cameraStalled}
            cameraOn={session.cameraOn}
            cameraLabel={session.diagnostics.cameraLabel}
            selectedCameraId={settings.selectedCameraId}
            availableCameras={session.availableCameras}
            frameGeometry={session.frameGeometry}
            pipWindow={pip.pipWindow}
            detectCount={session.diagnostics.detectCount}
            handsCount={session.diagnostics.handsCount}
            fps={session.diagnostics.fps}
            dwellSec={session.dwellSec}
            stage1DwellSec={settings.stage1DwellSec}
            stage2DwellSec={settings.stage2DwellSec}
            zoneScale={settings.zoneScale}
            pinchFilterEnabled={settings.pinchFilterEnabled}
            pinnedResponses={settings.pinnedResponses}
            workContext={settings.workContext}
            sitStandGuidanceEnabled={settings.sitStandGuidanceEnabled}
            postureState={session.rhythm.postureState}
            boutSeconds={session.rhythm.boutSeconds}
            sitWindowMinutes={settings.sitWindowMinutes}
            standWindowMinutes={settings.standWindowMinutes}
            restlessnessLevel={session.rhythm.restlessnessLevel}
            isSpeaking={session.rhythm.isSpeaking}
            inMeetingMode={session.inMeetingMode}
            pendingPosturePrompt={session.rhythm.pendingPosturePrompt}
            cameraAngleWarning={session.cameraAngleWarning}
            onAcknowledgeCameraAngle={session.acknowledgeCameraAngle}
            onToggleCamera={() => {
              pip.primeCanvasVideo();
              session.toggleCamera();
            }}
            onSelectCamera={handleSelectCamera}
            onRescanBestCamera={() => void session.rescanBestCamera('manual')}
            onUpdateWorkContext={(next) => updateSettings({ workContext: next })}
            onTogglePosture={session.setPostureManual}
            onConfirmPosturePrompt={session.confirmPosturePrompt}
            onToggleMeetingMode={session.toggleMeetingMode}
            onClearSpeaking={session.clearSpeaking}
            onCompleteCalmingReset={handleCompleteCalmingReset}
            onStart={() => {
              pip.primeCanvasVideo();
              void session.startSession();
            }}
            onStop={session.stopSession}
            onAutoCatch={handlePauseAutoCatch}
            onGraceRecovery={() => handlePauseGraceRecovery()}
            onFalseAlarm={handlePauseFalseAlarm}
            onCancelStage1FalseAlarm={handleCancelStage1FalseAlarm}
            onAdjustStage1Dwell={handleAdjustStage1Dwell}
            onAdjustZoneScale={handleAdjustZoneScale}
            onTogglePinchFilter={handleTogglePinchFilter}
            onTagFalseAlarm={(reason) => handleTagFalseAlarm(reason)}
            onClosePiP={() => void pip.closePiP()}
          />,
          pip.pipContainer
        )}

      {/* Minimal Warm Paper Header (4 calm top-level tabs) */}
      <header className="top-header">
        <div className="top-header-inner">
          <div className="brand-group">
            <span className="brand-mark" aria-hidden="true">
              <span
                className={`brand-dot ${session.status === 'running' ? 'brand-dot--live' : ''}`}
              />
            </span>
            <span className="brand-name">Still</span>
          </div>

          <nav className="nav-tabs" aria-label="Primary navigation">
            <button
              type="button"
              id="nav-today"
              className={`nav-tab ${activeTab === 'today' ? 'nav-tab--active' : ''}`}
              aria-current={activeTab === 'today' ? 'page' : undefined}
              onClick={() => setActiveTab('today')}
            >
              Today
            </button>
            <button
              type="button"
              id="nav-patterns"
              className={`nav-tab ${activeTab === 'patterns' ? 'nav-tab--active' : ''}`}
              aria-current={activeTab === 'patterns' ? 'page' : undefined}
              onClick={() => setActiveTab('patterns')}
            >
              Patterns
            </button>
            <button
              type="button"
              id="nav-calm"
              className={`nav-tab ${activeTab === 'calm' ? 'nav-tab--active' : ''}`}
              aria-current={activeTab === 'calm' ? 'page' : undefined}
              onClick={() => setActiveTab('calm')}
            >
              Calm
            </button>
            <button
              type="button"
              id="nav-settings"
              className={`nav-tab ${activeTab === 'settings' ? 'nav-tab--active' : ''}`}
              aria-current={activeTab === 'settings' ? 'page' : undefined}
              onClick={() => setActiveTab('settings')}
            >
              Settings
            </button>
          </nav>

          <button
            type="button"
            id="btn-theme-toggle"
            className="theme-btn"
            aria-label={`Switch to ${theme === 'light' ? 'dark editorial' : 'warm paper'} theme`}
            title={theme === 'light' ? 'Dark editorial theme' : 'Warm paper theme'}
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? 'Dark' : 'Paper'}
          </button>
        </div>
      </header>

      {/* Main Centered Editorial Column */}
      <main
        className="main-column"
        data-feedback-region={
          activeTab === 'today'
            ? 'Today View'
            : activeTab === 'patterns'
              ? 'Patterns View'
              : activeTab === 'calm'
                ? 'What Works View'
                : 'Settings View'
        }
      >
        {activeTab === 'today' && (
          <TodayView
            status={session.status}
            errorMessage={session.errorMessage}
            today={today}
            totalCalmSeconds={totalCalmSeconds}
            settings={settings}
            rhythm={session.rhythm}
            inMeetingMode={session.inMeetingMode}
            cameraOn={session.cameraOn}
            availableCameras={session.availableCameras}
            cameraAngleWarning={session.cameraAngleWarning}
            morningStory={morningStory}
            showIntro={!introDismissed && (!morningStory || getIntroPreference() === 'shown')}
            todayNotesCount={notes.filter((n) => n.dateKey === todayKey).length}
            onDismissIntro={() => {
              setIntroDismissedState(true);
              setIntroDismissed(true);
            }}
            onAddQuickNote={(text, tags) => {
              handleAddNote(text, tags);
              session.showWhisper('Note saved to Today & Patterns', undefined, 3200);
            }}
            onDismissMorningStory={handleDismissMorningStory}
            onOpenPatterns={() => setActiveTab('patterns')}
            onOpenCalmTools={() => setActiveTab('calm')}
            onOpenCameraSetup={handleOpenCameraSetup}
            onUpdateSettings={updateSettings}
            onSelectCamera={handleSelectCamera}
            onToggleCamera={() => {
              pip.primeCanvasVideo();
              session.toggleCamera();
            }}
            onToggleMeetingMode={session.toggleMeetingMode}
            onClearSpeaking={session.clearSpeaking}
            onSetPostureManual={session.setPostureManual}
            onConfirmPosturePrompt={session.confirmPosturePrompt}
            onAcknowledgeCameraAngle={session.acknowledgeCameraAngle}
            onRescanBestCamera={() => void session.rescanBestCamera('manual')}
            onSnoozeCalming={session.snoozeCalmingSuggestion}
            onCompleteCalmingReset={handleCompleteCalmingReset}
            onStart={() => {
              pip.primeCanvasVideo();
              void session.startSession();
            }}
            onStop={session.stopSession}
            pipSupported={pip.isSupported}
            autoPipSupported={pip.autoPipSupported}
            autoPipPermission={pip.autoPipPermission}
            pipKind={pip.pipKind}
            pipError={pip.pipError}
            onTogglePiP={() => {
              unlockAudio();
              void pip.togglePiP();
            }}
            recentFalseAlarms={falseAlarmTimestamps.length}
            onTuneAddDwell={handleTuneAddDwell}
            onTuneTightenZone={handleTuneTightenZone}
            onTuneEnablePinch={handleTuneEnablePinch}
            onDismissFalseAlarmNudge={handleDismissFalseAlarmNudge}
            stage1AutoCatch={session.stage1AutoCatch}
            onCancelStage1FalseAlarm={handleCancelStage1FalseAlarm}
            frameGeometry={session.frameGeometry}
            diagnostics={session.diagnostics}
          />
        )}

        {activeTab === 'patterns' && (
          <PatternsView
            days={days}
            buckets={buckets}
            events={events}
            notes={notes}
            restlessnessThreshold={settings.restlessnessThreshold}
            onAddNote={handleAddNote}
            onDeleteNote={handleDeleteNote}
            onCopiedDigest={() =>
              session.showWhisper('Plain-English daily summary copied', undefined, 3200)
            }
          />
        )}

        {activeTab === 'calm' && (
          <WhatWorksView
            settings={settings}
            onUpdateSettings={updateSettings}
            onLogCalmingReset={handleCompleteCalmingReset}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            activeSection={settingsSection}
            onChangeSection={setSettingsSection}
            settings={settings}
            calibration={calibration}
            theme={theme}
            autoPipSupported={pip.autoPipSupported}
            autoPipPermission={pip.autoPipPermission}
            availableCameras={session.availableCameras}
            sessionRunning={session.status === 'running'}
            videoRef={session.videoRef}
            frameGeometry={session.frameGeometry}
            dwellSec={session.dwellSec}
            diagnostics={session.diagnostics}
            introDismissed={introDismissed}
            onShowIntro={() => {
              setIntroDismissedState(false);
              setIntroDismissed(false);
              setActiveTab('today');
            }}
            onExportData={handleExportData}
            onImportFile={handleImportFile}
            onClearData={handleClearData}
            onUpdateSettings={updateSettings}
            onSelectCamera={handleSelectCamera}
            onCaptureNeutralPosture={session.captureNeutralPosture}
            onCapturePostureReference={session.capturePostureReference}
            onToggleDesktopBanner={() => void handleToggleDesktopBanner()}
            onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            onTestStage1={session.triggerTestCue}
            onTestStage2={() => {
              unlockAudio();
              setPauseSheetState({ open: true, isPreview: true });
            }}
          />
        )}
      </main>

      {session.whisper ? (
        <div className="whisper-toast" role="status" aria-live="polite">
          <span>{session.whisper.message}</span>
          {session.whisper.undoPostureTarget && (
            <button
              type="button"
              className="whisper-undo"
              onClick={session.undoAutoPostureSwitch}
            >
              Undo
            </button>
          )}
          {session.whisper.undoEventId && (
            <button
              type="button"
              className="whisper-undo"
              onClick={() =>
                handleUndoAutoCatchAsFalseAlarm(session.whisper!.undoEventId!)
              }
            >
              False alarm
            </button>
          )}
          {session.whisper.falseAlarmEventId && (
            <span className="whisper-tag-group">
              <button
                type="button"
                className="whisper-tag-btn"
                onClick={() =>
                  handleTagFalseAlarm('hands-on-desk', session.whisper!.falseAlarmEventId)
                }
              >
                Hands on desk
              </button>
              <button
                type="button"
                className="whisper-tag-btn"
                onClick={() =>
                  handleTagFalseAlarm('eye-scratch', session.whisper!.falseAlarmEventId)
                }
              >
                Eye scratch
              </button>
              <button
                type="button"
                className="whisper-tag-btn"
                onClick={() =>
                  handleTagFalseAlarm('drinking', session.whisper!.falseAlarmEventId)
                }
              >
                Drink
              </button>
              <button
                type="button"
                className="whisper-tag-btn"
                onClick={() =>
                  handleTagFalseAlarm('ear', session.whisper!.falseAlarmEventId)
                }
              >
                Ear
              </button>
              <button
                type="button"
                className="whisper-tag-btn"
                onClick={() =>
                  handleTagFalseAlarm('other', session.whisper!.falseAlarmEventId)
                }
              >
                Other
              </button>
            </span>
          )}
        </div>
      ) : session.welcomeBack ? (
        <div className="whisper-toast" role="status" aria-live="polite">
          <span>
            Welcome back · {session.welcomeBack.awayMinutes}m away
          </span>
          <button
            type="button"
            className="whisper-undo"
            onClick={() => handleWelcomeCalm(true)}
          >
            +{session.welcomeBack.awayMinutes}m calm
          </button>
          <button
            type="button"
            className="whisper-dismiss"
            aria-label="Dismiss welcome back notice"
            onClick={session.dismissWelcomeBack}
          >
            ✕
          </button>
        </div>
      ) : null}

      <PauseSheet
        open={pauseSheetState.open}
        isPreview={pauseSheetState.isPreview}
        userName={settings.userName}
        handInZone={Boolean(session.frameGeometry?.handInZone)}
        sessionRunning={session.status === 'running'}
        soundEnabled={settings.soundEnabled}
        repeatChimeEnabled={settings.stage2RepeatChime}
        pinnedResponses={settings.pinnedResponses}
        onAutoCatch={handlePauseAutoCatch}
        onGraceRecovery={handlePauseGraceRecovery}
        onFalseAlarm={handlePauseFalseAlarm}
      />
    </div>
  );
}

export default App;
