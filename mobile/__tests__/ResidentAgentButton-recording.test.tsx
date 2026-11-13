// Reanimated and gesture delivery are native I/O boundaries. Shared values must
// survive React renders, just as they do in the real UI runtime.
jest.mock('react-native-reanimated', () => {
  const React = require('react');
  const RN = require('react-native');
  return {
    __esModule: true,
    default: {
      View: RN.View,
      Text: RN.Text,
      createAnimatedComponent: (value: unknown) => value,
    },
    useSharedValue: (initial: unknown) => {
      const ref = React.useRef(null);
      if (!ref.current) {
        const shared = {
          value: initial,
          get: () => shared.value,
          set: (value: unknown) => {
            shared.value = value;
          },
        };
        ref.current = shared;
      }
      return ref.current;
    },
    useAnimatedStyle: (callback: () => unknown) => callback(),
    useAnimatedProps: (callback: () => unknown) => callback(),
    useDerivedValue: (callback: () => unknown) => ({
      value: callback(),
      get: callback,
    }),
    useEvent: () => () => {},
    setGestureState: () => {},
    runOnUI: (callback: unknown) => callback,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
    runOnJS: (callback: unknown) => callback,
  };
});

// Inject only the configured server address/token, not a fake surface workflow.
jest.mock('@/src/api/ServerProvider', () => ({
  DEFAULT_PORT: 8080,
  useServer: () => ({ workersToken: 'voice-test-token' }),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key: string) => {
      if (key === 'takusu.agent.ttsProviders')
        return JSON.stringify([
          {
            id: 'test',
            provider: 'test',
            voiceId: 'voice',
            language: 'ja',
            sampleRate: 24000,
          },
        ]);
      if (key === 'takusu.agent.activeTtsProvider') return 'test';
      return null;
    }),
    setItem: jest.fn(async () => {}),
  },
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
}));
jest.mock('expo-router', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: (path: string) => mockRoutes.push(path) }),
}));

import { act, render, screen, fireEvent } from '@testing-library/react-native';
import { PermissionsAndroid, Text, Pressable } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { getByGestureTestId } from 'react-native-gesture-handler/lib/commonjs/jestUtils';
import TakusuAudioModule from '@/modules/takusu-server/src/TakusuAudioModule';
import { SurfaceProvider } from '@/src/api/SurfaceContext';
import { VoiceProvider, useVoice } from '@/src/api/VoiceContext';
import { setRecordingChangeListener } from '@/src/utils/voice';
import { ThemeProvider } from '@/src/theme';
import { ResidentAgentButton } from '@/src/components/ResidentAgentButton';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let microphoneOpen = false;
let microphoneStarts = 0;
let startGate: ReturnType<typeof deferred<boolean>> | null;
let transcriptGate: ReturnType<typeof deferred<string>> | null;
let mockRoutes: string[] = [];
let surfaceState = 'idle';
let surfaceRevision = 1;
const remoteOperationId = 7;
let turns: string[] = [];
let surfaceEvents: string[] = [];
const xhrs: NativeXhr[] = [];
const originalXhr = Object.getOwnPropertyDescriptor(global, 'XMLHttpRequest');
const originalFetch = Object.getOwnPropertyDescriptor(global, 'fetch');

class NativeXhr {
  responseText = '';
  status = 200;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onerror: (() => void) | null = null;
  method = '';
  url = '';
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader() {}
  abort() {
    this.onabort?.();
  }
  send(body?: string) {
    xhrs.push(this);
    if (this.url.endsWith('/surface/events')) {
      this.responseText = `data: ${JSON.stringify({
        type: 'snapshot',
        scope: 'device',
        state: surfaceState,
        revision: surfaceRevision,
        ...(surfaceState !== 'idle' && { operation_id: remoteOperationId }),
      })}\n\n`;
      this.onprogress?.();
    } else if (this.url.endsWith('/turns/stream')) {
      turns.push(JSON.parse(body!).text);
      // Keep the remote turn pending: these tests own recording, not turn logic.
    }
  }
}

function httpResponse(value: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => value,
    text: async () => JSON.stringify(value),
  } as Response;
}

function SessionStatus() {
  const { isRecording, sessionActive, stopSession } = useVoice();
  return (
    <>
      <Text>{isRecording ? 'マイク使用中' : 'マイク停止'}</Text>
      <Text>{sessionActive ? '会話継続中' : '会話終了'}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="会話を終了"
        onPress={stopSession}
      >
        <Text>終了</Text>
      </Pressable>
    </>
  );
}

async function mount() {
  return render(
    <SafeAreaProvider
      initialMetrics={{
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
        frame: { x: 0, y: 0, width: 400, height: 800 },
      }}
    >
      <SurfaceProvider>
        <ThemeProvider theme="light">
          <VoiceProvider onRecordingChange={setRecordingChangeListener}>
            <SessionStatus />
            <ResidentAgentButton />
          </VoiceProvider>
        </ThemeProvider>
      </SurfaceProvider>
    </SafeAreaProvider>,
  );
}

function gesture() {
  return getByGestureTestId('resident-agent-button-pan') as any;
}
async function press() {
  await act(async () => {
    gesture().handlers.onBegin({ x: 200, y: 700, numberOfPointers: 1 });
  });
}
async function hold() {
  await press();
  await act(async () => {
    jest.advanceTimersByTime(400);
  });
}
async function release() {
  await act(async () => {
    gesture().handlers.onEnd({ x: 200, y: 700, numberOfPointers: 1 });
  });
}
async function cancel() {
  await act(async () => {
    gesture().handlers.onFinalize({}, false);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  microphoneOpen = false;
  microphoneStarts = 0;
  startGate = null;
  transcriptGate = null;
  mockRoutes = [];
  surfaceState = 'idle';
  surfaceRevision = 1;
  turns = [];
  surfaceEvents = [];
  xhrs.length = 0;
  jest
    .spyOn(PermissionsAndroid, 'request')
    .mockResolvedValue(PermissionsAndroid.RESULTS.GRANTED);
  (
    TakusuAudioModule.startRecordingWithEndpointing as jest.Mock
  ).mockImplementation(async () => {
    if (startGate) await startGate.promise;
    if (microphoneOpen) throw new Error('microphone already open');
    microphoneOpen = true;
    microphoneStarts++;
    return true;
  });
  (TakusuAudioModule.stopAndTranscribe as jest.Mock).mockImplementation(
    async () => {
      microphoneOpen = false;
      return transcriptGate
        ? await transcriptGate.promise
        : '今日の予定を教えて';
    },
  );
  Object.defineProperty(global, 'XMLHttpRequest', {
    value: NativeXhr,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(global, 'fetch', {
    writable: true,
    configurable: true,
    value: jest.fn(async (_url: string, init?: RequestInit) => {
      const url = String(_url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/surface/audio')) {
        surfaceEvents.push(body.callback);
        surfaceState =
          body.callback === 'listening' ? 'listening' : 'transcribing';
        return httpResponse({
          version: 1,
          scope: 'device',
          state: surfaceState,
          revision: ++surfaceRevision,
        });
      }
      if (url.endsWith('/surface/commands')) {
        const commandByState: Record<string, string> = {
          thinking: 'open-panel',
          waiting_for_approval: 'open-approval',
          error: 'show-recovery',
          speaking: 'stop-tts',
          listening: 'confirm-recording',
        };
        if (
          body.version !== 1 ||
          body.operation_id !== remoteOperationId ||
          body.command !== commandByState[surfaceState]
        ) {
          return {
            ...httpResponse({ error: 'invalid surface command' }),
            ok: false,
            status: 409,
          } as Response;
        }
        surfaceState = 'idle';
        return httpResponse({
          version: 1,
          command: body.command,
          accepted: true,
          snapshot: {
            scope: 'device',
            state: surfaceState,
            revision: ++surfaceRevision,
          },
        });
      }
      if (url.endsWith('/sessions'))
        return httpResponse({ session_id: 'recording-session' });
      return httpResponse({ version: 1, ok: true });
    }),
  });
});

afterEach(async () => {
  await act(async () => {
    jest.clearAllTimers();
  });
  jest.restoreAllMocks();
  if (originalXhr) Object.defineProperty(global, 'XMLHttpRequest', originalXhr);
  else Reflect.deleteProperty(global, 'XMLHttpRequest');
  if (originalFetch) Object.defineProperty(global, 'fetch', originalFetch);
  else Reflect.deleteProperty(global, 'fetch');
  jest.useRealTimers();
});

it('releases one recording into one visible utterance even if release is delivered twice', async () => {
  await mount();
  await hold();
  expect(screen.getByText('マイク使用中')).toBeTruthy();
  expect(microphoneOpen).toBe(true);
  await release();
  await release();
  expect(screen.getByText('「今日の予定を教えて」')).toBeTruthy();
  expect(turns).toEqual(['今日の予定を教えて']);
  expect(microphoneOpen).toBe(false);
  expect(microphoneStarts).toBe(1);
});

it('cancels a held recording without submitting an utterance', async () => {
  await mount();
  await hold();
  await cancel();
  expect(microphoneOpen).toBe(false);
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(screen.queryByText(/今日の予定を教えて/)).toBeNull();
  expect(turns).toEqual([]);
});

it('unmount clears a pending long press before it can open the microphone', async () => {
  const view = await mount();
  await press();
  await view.unmount();
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(microphoneOpen).toBe(false);
  expect(microphoneStarts).toBe(0);
});

it('unmount waits for native startup and then closes a late microphone', async () => {
  startGate = deferred<boolean>();
  const view = await mount();
  await hold();
  await view.unmount();
  await act(async () => {
    startGate!.resolve(true);
  });
  expect(microphoneOpen).toBe(false);
  expect(surfaceEvents).not.toContain('listening');
  expect(turns).toEqual([]);
});

it('does not accept a late transcript after the voice session was stopped', async () => {
  transcriptGate = deferred<string>();
  await mount();
  await hold();
  await release();
  await fireEvent.press(screen.getByLabelText('会話を終了'));
  await act(async () => {
    transcriptGate!.resolve('キャンセルした発話');
  });
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(screen.queryByText(/キャンセルした発話/)).toBeNull();
  expect(turns).toEqual([]);
});

it('ends the session on a microphone startup failure rather than leaving it active', async () => {
  (
    TakusuAudioModule.startRecordingWithEndpointing as jest.Mock
  ).mockRejectedValueOnce(new Error('permission revoked'));
  await mount();
  await hold();
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(screen.getByText('マイク停止')).toBeTruthy();
  expect(microphoneOpen).toBe(false);
  expect(turns).toEqual([]);
});

it('serializes release with pending native startup and ignores a second long press while stopping', async () => {
  startGate = deferred<boolean>();
  await mount();
  await hold();
  await release();
  await hold();
  await release();
  expect(microphoneStarts).toBe(0);
  await act(async () => {
    startGate!.resolve(true);
  });
  expect(microphoneOpen).toBe(false);
  expect(microphoneStarts).toBe(1);
  expect(screen.getByText('「今日の予定を教えて」')).toBeTruthy();
  expect(turns).toEqual(['今日の予定を教えて']);
});

it('does not submit a transcript that arrives after unmount', async () => {
  transcriptGate = deferred<string>();
  const view = await mount();
  await hold();
  await release();
  await view.unmount();
  await act(async () => {
    transcriptGate!.resolve('非表示になってからの発話');
  });
  expect(microphoneOpen).toBe(false);
  expect(turns).toEqual([]);
});

it('closing the voice panel ends the session without rearming its microphone', async () => {
  await mount();
  await hold();
  await release();
  expect(screen.getByText('「今日の予定を教えて」')).toBeTruthy();
  await fireEvent.press(screen.getByLabelText('閉じる'));
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(screen.queryByText(/今日の予定を教えて/)).toBeNull();
  expect(microphoneOpen).toBe(false);
  expect(microphoneStarts).toBe(1);
});

it('a cancelled short press neither navigates nor starts recording later', async () => {
  await mount();
  await press();
  await cancel();
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(mockRoutes).toEqual([]);
  expect(microphoneStarts).toBe(0);
});

it('a short tap preserves the existing open-agent operation without recording', async () => {
  await mount();
  await press();
  await release();
  expect(mockRoutes).toEqual(['/agent']);
  expect(microphoneStarts).toBe(0);
});

it('ends the session after silence and does not open a turn', async () => {
  (TakusuAudioModule.stopAndTranscribe as jest.Mock).mockResolvedValueOnce(
    '  ',
  );
  await mount();
  await hold();
  await release();
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(turns).toEqual([]);
});

it.each([
  ['thinking', '考え中', '/agent'],
  ['waiting_for_approval', '承認待ち', '/agent'],
  ['error', 'エラー', '/agent'],
  ['speaking', '話しています', null],
  ['listening', '話してください', null],
] as const)(
  'a tap in %s performs the matching remote operation before showing its result',
  async (state, label, route) => {
    surfaceState = state;
    await mount();
    expect(screen.getByLabelText(label)).toBeTruthy();
    await press();
    await release();
    // The HTTP fake rejects incorrect commands/operation ids. Seeing idle proves
    // that the actual client and provider applied the matching server response.
    expect(screen.getByLabelText('エージェント')).toBeTruthy();
    expect(mockRoutes).toEqual(route ? [route] : []);
    expect(microphoneStarts).toBe(0);
  },
);

it('an upward fling opens task creation once and cancels its pending microphone timer', async () => {
  await mount();
  await press();
  await act(async () => {
    for (const y of [-80, -100])
      gesture().handlers.onUpdate({
        translationX: 0,
        translationY: y,
        velocityY: -1000,
      });
  });
  await release();
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(mockRoutes).toEqual(['/task/add']);
  expect(microphoneStarts).toBe(0);
});

it('a small slide does not turn into a tap or a delayed recording', async () => {
  await mount();
  await press();
  await act(async () => {
    gesture().handlers.onUpdate({
      translationX: 0,
      translationY: -10,
      velocityY: 0,
    });
  });
  await release();
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(mockRoutes).toEqual([]);
  expect(microphoneStarts).toBe(0);
});

it('a transcription failure leaves the microphone closed and the voice session ended', async () => {
  transcriptGate = deferred<string>();
  await mount();
  await hold();
  await release();
  await act(async () => {
    transcriptGate!.reject(new Error('ASR failed'));
  });
  expect(screen.getByText('会話終了')).toBeTruthy();
  expect(microphoneOpen).toBe(false);
  expect(turns).toEqual([]);
});
