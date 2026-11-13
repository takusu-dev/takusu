import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { VoiceProvider, useVoice } from '@/src/api/VoiceContext';

function wrapper({ children }: { children: ReactNode }) {
  return <VoiceProvider>{children}</VoiceProvider>;
}

async function advance(milliseconds: number) {
  await act(() => jest.advanceTimersByTime(milliseconds));
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('ends a conversation after thirty seconds of inactivity, not before', async () => {
  const { result } = await renderHook(useVoice, { wrapper });
  await act(() => result.current.startSession());
  await advance(29999);
  expect(result.current.sessionActive).toBe(true);
  await advance(1);
  expect(result.current.sessionActive).toBe(false);
});

it('does not time out while recording and starts a fresh idle period when recording ends', async () => {
  const { result } = await renderHook(useVoice, { wrapper });
  await act(() => result.current.startSession());
  await advance(25000);
  await act(() => result.current.setIsRecording(true));
  await advance(60000);
  expect(result.current.sessionActive).toBe(true);
  await act(() => result.current.setIsRecording(false));
  await advance(29999);
  expect(result.current.sessionActive).toBe(true);
  await advance(1);
  expect(result.current.sessionActive).toBe(false);
});

it('extends the idle period on activity instead of leaving the old deadline armed', async () => {
  const { result } = await renderHook(useVoice, { wrapper });
  await act(() => result.current.startSession());
  await advance(25000);
  await act(() => result.current.resetIdleTimeout());
  await advance(29999);
  expect(result.current.sessionActive).toBe(true);
  await advance(1);
  expect(result.current.sessionActive).toBe(false);
});

it('does not let a stopped conversation end a subsequently started one', async () => {
  const { result } = await renderHook(useVoice, { wrapper });
  await act(() => result.current.startSession());
  await advance(20000);
  await act(() => result.current.stopSession());
  expect(result.current.sessionActive).toBe(false);
  await advance(5000);
  await act(() => result.current.startSession());
  await advance(5000); // The previous conversation's deadline would fire here.
  expect(result.current.sessionActive).toBe(true);
  await advance(24999);
  expect(result.current.sessionActive).toBe(true);
  await advance(1);
  expect(result.current.sessionActive).toBe(false);
});

function recordingSource() {
  const listeners = new Set<(recording: boolean) => void>();
  return {
    subscribe(listener: (recording: boolean) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(recording: boolean) {
      for (const listener of listeners) listener(recording);
    },
    get activeSubscriptions() {
      return listeners.size;
    },
  };
}

it('only accepts recording events from the current native source and detaches on unmount', async () => {
  const first = recordingSource();
  const second = recordingSource();
  let source = first;
  const { result, rerender, unmount } = await renderHook(useVoice, {
    wrapper: ({ children }) => (
      <VoiceProvider onRecordingChange={source.subscribe}>
        {children}
      </VoiceProvider>
    ),
  });
  await act(() => first.emit(true));
  expect(result.current.isRecording).toBe(true);
  await act(() => first.emit(false));
  expect(result.current.isRecording).toBe(false);

  source = second;
  await rerender({});
  await act(() => first.emit(true));
  expect(result.current.isRecording).toBe(false);
  await act(() => second.emit(true));
  expect(result.current.isRecording).toBe(true);
  await act(() => first.emit(false));
  expect(result.current.isRecording).toBe(true);

  await unmount();
  expect(first.activeSubscriptions).toBe(0);
  expect(second.activeSubscriptions).toBe(0);
});
