import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  StyleSheet,
  View,
  useWindowDimensions,
  type KeyboardEvent,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  runOnJS,
} from 'react-native-reanimated';
import { usePathname, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSurface } from '@/src/api/SurfaceContext';
import { useVoice } from '@/src/api/VoiceContext';
import { useColors, type ColorSet } from '@/src/theme';
import { haptic } from '@/src/components/haptics';
import {
  startRecording,
  stopAndTranscribe,
  setEndpointingEnabled,
} from '@/src/utils/voice';
import { AgentCompactPanel } from '@/src/components/AgentCompactPanel';
import type { SurfaceSnapshot } from '@/src/api/agentTypes';

const BUTTON_SIZE = 56;
const TASKADD_SLIDE_THRESHOLD = 60;
const LONG_PRESS_MS = 400;
const DRAG_THRESHOLD = 30;
const VELOCITY_THRESHOLD = 800;
const POSITION_KEY = 'takusu.residentAgentButton.position';

function iconForState(snapshot: SurfaceSnapshot | null) {
  if (!snapshot) return 'chatbubble' as const;
  switch (snapshot.state) {
    case 'listening':
      return 'mic' as const;
    case 'transcribing':
      return 'ellipsis-horizontal' as const;
    case 'thinking':
      return 'sparkles' as const;
    case 'waiting_for_user':
      return 'help-circle' as const;
    case 'waiting_for_approval':
      return 'checkmark-circle' as const;
    case 'speaking':
      return 'volume-high' as const;
    case 'error':
      return 'warning' as const;
    case 'idle':
    default:
      return 'chatbubble' as const;
  }
}

function colorForState(colors: ColorSet, snapshot: SurfaceSnapshot | null) {
  if (!snapshot) return colors.brand;
  switch (snapshot.state) {
    case 'listening':
    case 'transcribing':
      return colors.brand;
    case 'thinking':
      return colors.brandLight;
    case 'waiting_for_approval':
      return colors.warning;
    case 'speaking':
      return colors.success;
    case 'error':
      return colors.error;
    case 'idle':
    case 'waiting_for_user':
    default:
      return colors.brand;
  }
}

function stateLabel(snapshot: SurfaceSnapshot | null): string {
  if (!snapshot) return 'エージェント';
  switch (snapshot.state) {
    case 'idle':
      return 'エージェント';
    case 'listening':
      return '話してください';
    case 'transcribing':
      return '書き起こし中';
    case 'thinking':
      return '考え中';
    case 'waiting_for_user':
      return '確認待ち';
    case 'waiting_for_approval':
      return '承認待ち';
    case 'speaking':
      return '話しています';
    case 'error':
      return 'エラー';
  }
}

interface ButtonCapture {
  start: Promise<void>;
  stop?: Promise<string>;
  finishing: boolean;
  cancelled: boolean;
}

interface ButtonPosition {
  x: number;
  y: number;
}

interface ResidentAgentButtonProps {
  /** Override the default center position. A saved AsyncStorage position still takes precedence. */
  defaultPosition?: ButtonPosition;
}

/**
 * App-wide resident agent button.
 *
 * The gesture callbacks run on the Reanimated UI thread. All JS-side actions
 * (recording, routing, AsyncStorage, timers) are scheduled with `runOnJS`,
 * while per-gesture state and position live in `SharedValue`s so the worklet
 * can read and write them without crossing the JS/UI bridge.
 */
export function ResidentAgentButton({
  defaultPosition,
}: ResidentAgentButtonProps) {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const pathname = usePathname();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { top, left, right, bottom } = insets;
  const { width, height } = useWindowDimensions();
  const { snapshot, agentClient, sendCommand, reportAudio } = useSurface();
  const {
    setIsRecording,
    setPendingSessionId,
    sessionActive,
    startSession,
    stopSession,
  } = useVoice();

  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [panelVisible, setPanelVisible] = useState(false);
  const [surfaceTranscript, setSurfaceTranscript] = useState('');
  const [surfaceSessionId, setSurfaceSessionId] = useState<
    string | undefined
  >();

  // Boundaries and position are shared values so the gesture worklet can read
  // them directly. They update when the window, insets, or keyboard change.
  const minX = useSharedValue(0);
  const maxX = useSharedValue(0);
  const minY = useSharedValue(0);
  const maxY = useSharedValue(0);

  const screenWidth = width || 0;
  const screenHeight = height || 0;

  const startPos = useMemo<ButtonPosition>(() => {
    if (defaultPosition) return defaultPosition;
    return {
      x: (screenWidth - BUTTON_SIZE) / 2,
      y: (screenHeight - BUTTON_SIZE) / 2,
    };
  }, [defaultPosition, screenWidth, screenHeight]);

  // Start off-screen; the default-position effect will move the button to a
  // valid center (or saved) position once dimensions are known.
  const buttonX = useSharedValue(-BUTTON_SIZE);
  const buttonY = useSharedValue(-BUTTON_SIZE);
  const needsDefaultPosition = useRef(true);
  const positionRestored = useRef(false);

  useEffect(() => {
    minX.value = left + 8;
    maxX.value = screenWidth - BUTTON_SIZE - right - 8;
    minY.value = top + 8;
    maxY.value = screenHeight - BUTTON_SIZE - bottom - 8 - keyboardHeight;
    // Clamp the current position whenever the available screen area changes
    // (rotation, keyboard show/hide, safe-area updates). Skip clamping while
    // the default-position effect has not yet placed the button, otherwise the
    // off-screen initial value (-BUTTON_SIZE) gets snapped to the top-left.
    if (screenWidth <= 0 || screenHeight <= 0) return;
    if (needsDefaultPosition.current) return;
    buttonX.value = Math.max(minX.value, Math.min(maxX.value, buttonX.value));
    buttonY.value = Math.max(minY.value, Math.min(maxY.value, buttonY.value));
  }, [
    top,
    left,
    right,
    bottom,
    screenWidth,
    screenHeight,
    keyboardHeight,
    buttonX,
    buttonY,
    minX,
    maxX,
    minY,
    maxY,
  ]);

  // Load the saved position once the screen dimensions are known. The restore
  // happens at most once; any later dimension changes are handled by the
  // boundary clamping effect above.
  useEffect(() => {
    if (screenWidth <= 0 || screenHeight <= 0 || positionRestored.current)
      return;
    positionRestored.current = true;
    AsyncStorage.getItem(POSITION_KEY)
      .then((raw) => {
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (
            parsed &&
            typeof parsed === 'object' &&
            'x' in parsed &&
            'y' in parsed &&
            typeof (parsed as ButtonPosition).x === 'number' &&
            typeof (parsed as ButtonPosition).y === 'number'
          ) {
            const pos = parsed as ButtonPosition;
            const x = Math.max(minX.value, Math.min(maxX.value, pos.x));
            const y = Math.max(minY.value, Math.min(maxY.value, pos.y));
            buttonX.value = withSpring(x);
            buttonY.value = withSpring(y);
            needsDefaultPosition.current = false;
          }
        } catch {
          // ignore malformed saved position
        }
      })
      .catch(() => {});
  }, [screenWidth, screenHeight, buttonX, buttonY, minX, maxX, minY, maxY]);

  // Default position: center once we have a valid screen size. This also
  // replaces any invalid -BUTTON_SIZE initial value from first render.
  useEffect(() => {
    if (!needsDefaultPosition.current) return;
    if (screenWidth <= 0 || screenHeight <= 0) return;
    const x = Math.max(minX.value, Math.min(maxX.value, startPos.x));
    const y = Math.max(minY.value, Math.min(maxY.value, startPos.y));
    buttonX.value = withSpring(x);
    buttonY.value = withSpring(y);
    needsDefaultPosition.current = false;
  }, [
    screenWidth,
    screenHeight,
    startPos,
    buttonX,
    buttonY,
    minX,
    maxX,
    minY,
    maxY,
  ]);

  // Keyboard avoidance: shift the button up when the keyboard appears.
  useEffect(() => {
    const show = (e: KeyboardEvent) =>
      setKeyboardHeight(e.endCoordinates.height);
    const hide = () => setKeyboardHeight(0);
    const showSub = Keyboard.addListener('keyboardDidShow', show);
    const hideSub = Keyboard.addListener('keyboardDidHide', hide);
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  // Per-gesture state lives in shared values so the worklet can access it.
  const recording = useSharedValue(false);
  const didUpdate = useSharedValue(false);
  const didDrag = useSharedValue(false);
  const didSlide = useSharedValue(false);
  const routed = useSharedValue(false);
  const released = useSharedValue(false);
  const startTime = useSharedValue(0);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The surface snapshot changes frequently; keep a ref so `handleTap` does not
  // recreate the gesture object on every SSE update.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const mountedRef = useRef(true);
  const captureRef = useRef<ButtonCapture | null>(null);
  const panelVisibleRef = useRef(false);
  const sessionActiveRef = useRef(sessionActive);
  sessionActiveRef.current = sessionActive;

  const openAgent = useCallback(() => {
    if (pathname === '/agent') return;
    if (agentClient) {
      setPendingSessionId(`__new__${Date.now()}`);
    }
    router.push('/agent');
  }, [pathname, router, agentClient, setPendingSessionId]);

  const openTaskAdd = useCallback(() => {
    if (pathname === '/task/add') return;
    router.push('/task/add');
  }, [pathname, router]);

  const hapticLight = useCallback(() => {
    haptic.light();
  }, []);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  // Startup and stop must be serialized: stopping while permission/configure
  // is pending can otherwise finish before the native microphone actually opens.
  const stopCapture = useCallback((capture: ButtonCapture) => {
    capture.stop ??= capture.start.then(() => stopAndTranscribe());
    return capture.stop;
  }, []);

  const cancelRecording = useCallback(() => {
    const capture = captureRef.current;
    if (!capture || capture.cancelled) return;
    capture.cancelled = true;
    recording.value = false;
    setIsRecording(false);
    stopSession();
    setEndpointingEnabled(false);
    void stopCapture(capture)
      .catch(() => {})
      .finally(() => {
        if (captureRef.current === capture) captureRef.current = null;
      });
  }, [recording, setIsRecording, stopCapture, stopSession]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearLongPressTimer();
      cancelRecording();
    };
  }, [agentClient, clearLongPressTimer, cancelRecording]);

  // Timeout/external stop invalidates in-flight transcription as well as capture.
  useEffect(() => {
    if (!sessionActive) cancelRecording();
  }, [sessionActive, cancelRecording]);

  useEffect(() => {
    if (pathname === '/agent' || pathname === '/task/add') {
      clearLongPressTimer();
      cancelRecording();
    }
  }, [pathname, clearLongPressTimer, cancelRecording]);

  const beginRecording = useCallback(async () => {
    if (!mountedRef.current || captureRef.current || !agentClient) return;
    const capture: ButtonCapture = {
      start: Promise.resolve(),
      finishing: false,
      cancelled: false,
    };
    captureRef.current = capture;
    recording.value = true;
    setIsRecording(true);
    startSession();
    setEndpointingEnabled(true);
    capture.start = startRecording();
    try {
      await capture.start;
      if (!mountedRef.current || capture.cancelled || capture.finishing) return;
      await reportAudio('listening');
    } catch {
      if (captureRef.current !== capture || capture.cancelled) return;
      captureRef.current = null;
      recording.value = false;
      setIsRecording(false);
      stopSession();
      setEndpointingEnabled(false);
    }
  }, [
    agentClient,
    reportAudio,
    setIsRecording,
    recording,
    startSession,
    stopSession,
  ]);

  const finishRecording = useCallback(async () => {
    const capture = captureRef.current;
    if (!capture || capture.finishing || capture.cancelled) return;
    capture.finishing = true;
    recording.value = false;
    setIsRecording(false);
    try {
      const transcript = await stopCapture(capture);
      if (!mountedRef.current || capture.cancelled) return;
      await reportAudio('transcribing');
      if (!mountedRef.current || capture.cancelled) return;
      if (transcript.trim()) {
        setSurfaceTranscript(transcript);
        setSurfaceSessionId(undefined);
        panelVisibleRef.current = true;
        setPanelVisible(true);
      } else {
        setSurfaceTranscript('');
        stopSession();
        setEndpointingEnabled(false);
      }
    } catch {
      if (!mountedRef.current || capture.cancelled) return;
      stopSession();
      setEndpointingEnabled(false);
    } finally {
      if (captureRef.current === capture) captureRef.current = null;
    }
  }, [reportAudio, setIsRecording, recording, stopCapture, stopSession]);

  const cancelGesture = useCallback(() => {
    released.value = true;
    clearLongPressTimer();
    cancelRecording();
  }, [released, clearLongPressTimer, cancelRecording]);

  const startLongPressTimer = useCallback(() => {
    clearLongPressTimer();
    longPressTimerRef.current = setTimeout(() => {
      beginRecording();
    }, LONG_PRESS_MS);
  }, [clearLongPressTimer, beginRecording]);

  const setStartTime = useCallback(() => {
    startTime.value = Date.now();
  }, [startTime]);

  const savePosition = useCallback(
    (x: number, y: number) => {
      const pos = {
        x: Math.max(minX.value, Math.min(maxX.value, x)),
        y: Math.max(minY.value, Math.min(maxY.value, y)),
      };
      AsyncStorage.setItem(POSITION_KEY, JSON.stringify(pos)).catch(() => {});
    },
    [minX, maxX, minY, maxY],
  );

  const reset = useCallback(() => {
    clearLongPressTimer();
    didUpdate.value = false;
    didDrag.value = false;
    didSlide.value = false;
    routed.value = false;
    released.value = false;
    startTime.value = 0;
  }, [
    clearLongPressTimer,
    didUpdate,
    didDrag,
    didSlide,
    routed,
    released,
    startTime,
  ]);

  const handleTap = useCallback(async () => {
    const current = snapshotRef.current;
    if (!current) {
      openAgent();
      return;
    }
    switch (current.state) {
      case 'listening':
        // release() already handles finishRecording when recording is active,
        // so this is only reached when the user is not recording.
        await sendCommand('confirm-recording', current.operation_id);
        break;
      case 'speaking':
        await sendCommand('stop-tts', current.operation_id);
        break;
      case 'thinking':
        await sendCommand('open-panel', current.operation_id);
        openAgent();
        break;
      case 'waiting_for_approval':
        await sendCommand('open-approval', current.operation_id);
        openAgent();
        break;
      case 'error':
        await sendCommand('show-recovery', current.operation_id);
        openAgent();
        break;
      case 'waiting_for_user':
      case 'idle':
      case 'transcribing':
      default:
        // Tapping while a continuous session is idle ends it.
        if (sessionActive && current.state !== 'transcribing') {
          stopSession();
          setEndpointingEnabled(false);
          return;
        }
        openAgent();
        break;
    }
  }, [openAgent, sendCommand, sessionActive, stopSession]);

  // Release runs on the JS thread so it can use Date.now() and React state.
  const release = useCallback(async () => {
    if (released.value) return;
    released.value = true;
    clearLongPressTimer();
    if (routed.value) {
      reset();
      return;
    }
    if (captureRef.current?.finishing) return;
    if (recording.value) {
      finishRecording();
      return;
    }
    if (didSlide.value) {
      reset();
      return;
    }
    if (didDrag.value) {
      savePosition(buttonX.value, buttonY.value);
      reset();
      return;
    }
    if (didUpdate.value) {
      // A small slide was detected; do not open the agent.
      reset();
      return;
    }
    const elapsed = Date.now() - startTime.value;
    if (elapsed < LONG_PRESS_MS) {
      try {
        await handleTap();
      } catch (e) {
        console.error(e);
      }
    }
    reset();
  }, [
    clearLongPressTimer,
    reset,
    finishRecording,
    handleTap,
    savePosition,
    released,
    routed,
    recording,
    didSlide,
    didDrag,
    didUpdate,
    startTime,
    buttonX,
    buttonY,
  ]);

  const closePanel = useCallback(() => {
    panelVisibleRef.current = false;
    cancelRecording();
    stopSession();
    setEndpointingEnabled(false);
    setPanelVisible(false);
    setSurfaceTranscript('');
    setSurfaceSessionId(undefined);
  }, [cancelRecording, stopSession]);

  const onPanelComplete = useCallback(() => {
    if (!mountedRef.current || !panelVisibleRef.current) return;
    // The surface turn has finished; keep the panel open so the user can read
    // the result, but clear the transcript so a new turn can start.
    setSurfaceTranscript('');
    // Do not re-arm the microphone while the user is reviewing an approval
    // request; the next utterance could overwrite the pending approval.
    if (snapshotRef.current?.state === 'waiting_for_approval') {
      return;
    }
    // A continuous voice session re-arms the microphone after each turn so the
    // user can keep talking (multi-turn continuation).
    if (sessionActiveRef.current) {
      beginRecording();
    }
  }, [beginRecording]);

  const surfaceSpec = useMemo(
    () => ({
      transcript: surfaceTranscript,
      sessionId: surfaceSessionId,
      inputPath: 'voice' as const,
      onComplete: onPanelComplete,
    }),
    [surfaceTranscript, surfaceSessionId, onPanelComplete],
  );

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-8, 8])
        .failOffsetX([-24, 24])
        .withTestId('resident-agent-button-pan')
        .onBegin(() => {
          'worklet';
          startX.value = buttonX.value;
          startY.value = buttonY.value;
          didUpdate.value = false;
          didDrag.value = false;
          didSlide.value = false;
          routed.value = false;
          released.value = false;
          startTime.value = 0;
          runOnJS(setStartTime)();
          runOnJS(startLongPressTimer)();
        })
        .onUpdate((e) => {
          'worklet';
          const absX = Math.abs(e.translationX);
          const absY = Math.abs(e.translationY);

          if (recording.value) {
            // While recording the button stays in place; the user can release
            // to finish.
            return;
          }

          // Quick upward fling → add task. Velocity distinguishes a flick from
          // a slow drag.
          if (
            !didSlide.value &&
            !didDrag.value &&
            absY > absX &&
            e.translationY < -TASKADD_SLIDE_THRESHOLD &&
            absX < 20 &&
            e.velocityY < -VELOCITY_THRESHOLD
          ) {
            didSlide.value = true;
            routed.value = true;
            runOnJS(hapticLight)();
            runOnJS(openTaskAdd)();
            runOnJS(clearLongPressTimer)();
            return;
          }

          if (!didUpdate.value) {
            didUpdate.value = true;
          }

          const moved = absX > DRAG_THRESHOLD || absY > DRAG_THRESHOLD;
          if (moved && !didDrag.value) {
            didDrag.value = true;
            runOnJS(clearLongPressTimer)();
          }

          if (didDrag.value) {
            buttonX.value = Math.max(
              minX.value,
              Math.min(maxX.value, startX.value + e.translationX),
            );
            buttonY.value = Math.max(
              minY.value,
              Math.min(maxY.value, startY.value + e.translationY),
            );
          }
        })
        .onEnd(() => {
          'worklet';
          runOnJS(release)();
        })
        .onFinalize((_e, success) => {
          'worklet';
          if (!success) {
            runOnJS(cancelGesture)();
          }
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      hapticLight,
      openTaskAdd,
      cancelGesture,
      clearLongPressTimer,
      startLongPressTimer,
      setStartTime,
      release,
      buttonX,
      buttonY,
      minX,
      maxX,
      minY,
      maxY,
      startX,
      startY,
      startTime,
      didUpdate,
      didDrag,
      didSlide,
      routed,
      released,
      recording,
    ],
  );

  const buttonStyle = useAnimatedStyle(
    () => ({
      transform: [{ translateX: buttonX.value }, { translateY: buttonY.value }],
    }),
    [],
  );

  const icon = useMemo(() => iconForState(snapshot), [snapshot]);
  const backgroundColor = useMemo(
    () => colorForState(colors, snapshot),
    [colors, snapshot],
  );

  // Avoid the OS gesture areas and keyboard; the clamp already respects safe
  // insets, so the absolute top/left position is sufficient.
  if (pathname === '/agent' || pathname === '/task/add') {
    return null;
  }

  return (
    <View
      style={[
        styles.container,
        {
          bottom: 0,
          left: 0,
          right: 0,
          top: 0,
        },
      ]}
      pointerEvents="box-none"
    >
      <GestureDetector gesture={panGesture}>
        <Reanimated.View
          style={[styles.button, buttonStyle, { backgroundColor }]}
          accessibilityRole="button"
          accessibilityLabel={stateLabel(snapshot)}
        >
          <Ionicons name={icon} size={28} color={colors.white} />
        </Reanimated.View>
      </GestureDetector>
      <AgentCompactPanel
        visible={panelVisible}
        onClose={closePanel}
        agentClient={agentClient}
        snapshot={snapshot}
        surface={surfaceSpec}
      />
    </View>
  );
}

const makeStyles = (colors: ColorSet) =>
  StyleSheet.create({
    container: {
      position: 'absolute',
      zIndex: 100,
    },
    button: {
      position: 'absolute',
      width: BUTTON_SIZE,
      height: BUTTON_SIZE,
      borderRadius: BUTTON_SIZE / 2,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: colors.shadow,
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.3,
      shadowRadius: 4,
      elevation: 4,
    },
  });
