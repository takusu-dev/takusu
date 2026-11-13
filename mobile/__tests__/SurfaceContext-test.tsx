import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { SurfaceProvider, useSurface } from '@/src/api/SurfaceContext';
import type { SurfaceSnapshot } from '@/src/api/agentTypes';

let mockToken = 'first-token';
jest.mock('@/src/api/ServerProvider', () => ({
  DEFAULT_PORT: 3838,
  useServer: () => ({ workersToken: mockToken }),
}));

// Only the network boundary is fake. AgentClient still parses SSE, decodes
// snapshots, sends authenticated HTTP requests and manages reconnect timers.
class SurfaceStream {
  static opened: SurfaceStream[] = [];
  status = 200;
  responseText = '';
  headers: Record<string, string> = {};
  aborted = false;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open(method: string, url: string) {
    if (method !== 'GET' || !url.endsWith('/api/agent/v1/surface/events')) {
      throw new Error(`Unexpected stream: ${method} ${url}`);
    }
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send() {
    SurfaceStream.opened.push(this);
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  emit(next: SurfaceSnapshot, type = 'state_changed') {
    this.responseText += `data: ${JSON.stringify({ ...next, type })}\n\n`;
    this.onprogress?.();
  }
}

function snapshot(
  state: SurfaceSnapshot['state'],
  revision: number,
): SurfaceSnapshot {
  return { scope: 'device', state, revision, operation_id: 7 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as Response;
}

function wrapper({ children }: { children: ReactNode }) {
  return <SurfaceProvider>{children}</SurfaceProvider>;
}

const originalNetwork = new Map(
  ['XMLHttpRequest', 'fetch'].map(
    (name) => [name, Object.getOwnPropertyDescriptor(global, name)] as const,
  ),
);

beforeEach(() => {
  jest.useFakeTimers();
  mockToken = 'first-token';
  SurfaceStream.opened = [];
  Object.defineProperty(global, 'XMLHttpRequest', {
    configurable: true,
    writable: true,
    value: SurfaceStream,
  });
  Object.defineProperty(global, 'fetch', {
    configurable: true,
    writable: true,
    value: jest.fn().mockRejectedValue(new Error('Unexpected HTTP request')),
  });
});

afterEach(() => {
  for (const [name, descriptor] of originalNetwork) {
    if (descriptor) Object.defineProperty(global, name, descriptor);
    else Reflect.deleteProperty(global, name);
  }
  jest.useRealTimers();
});

it('does not subscribe or send commands without server credentials', async () => {
  mockToken = '';
  const { result } = await renderHook(useSurface, { wrapper });
  expect(result.current.snapshot).toBeNull();
  expect(result.current.connected).toBe(false);
  expect(await result.current.sendCommand('stop-tts')).toBeNull();
  expect(await result.current.reportAudio('playback_finished')).toBeNull();
  expect(SurfaceStream.opened).toHaveLength(0);
});

it.each(['command', 'audio'] as const)(
  'does not let a delayed %s response rewind a newer streamed state',
  async (kind) => {
    const pending = deferred<Response>();
    jest.mocked(fetch).mockImplementationOnce(async (url, init) => {
      expect(String(url)).toContain(
        kind === 'command' ? '/surface/commands' : '/surface/audio',
      );
      expect(init?.headers).toMatchObject({
        Authorization: 'Bearer first-token',
      });
      expect(JSON.parse(String(init?.body)).operation_id).toBe(7);
      return pending.promise;
    });
    const { result } = await renderHook(useSurface, { wrapper });
    const stream = SurfaceStream.opened[0];
    await act(() => stream.emit(snapshot('speaking', 1), 'snapshot'));
    let action!: Promise<unknown>;
    await act(() => {
      action =
        kind === 'command'
          ? result.current.sendCommand('stop-tts', 7)
          : result.current.reportAudio('playback_finished', 7);
    });
    await act(() => stream.emit(snapshot('waiting_for_approval', 2)));
    await act(async () => {
      const old = snapshot('idle', 1);
      pending.resolve(
        jsonResponse(
          kind === 'command'
            ? { command: 'stop-tts', accepted: true, snapshot: old }
            : old,
        ),
      );
      await action;
    });
    expect(result.current.snapshot).toEqual(
      snapshot('waiting_for_approval', 2),
    );
  },
);

it('clears the old account state and ignores its outstanding command after credentials change', async () => {
  const pending = deferred<Response>();
  jest.mocked(fetch).mockReturnValueOnce(pending.promise);
  const { result, rerender } = await renderHook(useSurface, { wrapper });
  const oldStream = SurfaceStream.opened[0];
  await act(() =>
    oldStream.emit(snapshot('waiting_for_approval', 40), 'snapshot'),
  );
  let action!: ReturnType<typeof result.current.sendCommand>;
  await act(() => {
    action = result.current.sendCommand('open-approval', 7);
  });

  mockToken = 'second-token';
  await rerender({});
  expect(result.current.snapshot).toBeNull();
  expect(result.current.connected).toBe(false);
  expect(oldStream.aborted).toBe(true);
  const currentStream = SurfaceStream.opened[1];
  expect(currentStream.headers.Authorization).toBe('Bearer second-token');
  await act(() => currentStream.emit(snapshot('idle', 0), 'snapshot'));
  await act(async () => {
    pending.resolve(
      jsonResponse({
        command: 'open-approval',
        accepted: true,
        snapshot: snapshot('thinking', 99),
      }),
    );
    expect(await action).toBeNull();
    oldStream.emit(snapshot('error', 100));
  });
  expect(result.current.snapshot).toEqual(snapshot('idle', 0));
});

it('does not leak an old request failure into a new authenticated connection', async () => {
  const pending = deferred<Response>();
  jest.mocked(fetch).mockReturnValueOnce(pending.promise);
  const { result, rerender } = await renderHook(useSurface, { wrapper });
  let action!: ReturnType<typeof result.current.reportAudio>;
  await act(() => {
    action = result.current.reportAudio('playback_finished', 7);
  });
  mockToken = 'second-token';
  await rerender({});
  await act(() =>
    SurfaceStream.opened[1].emit(snapshot('listening', 0), 'snapshot'),
  );
  await act(async () => {
    pending.reject(new Error('old account denied'));
    await action;
  });
  expect(result.current.error).toBeNull();
  expect(result.current.snapshot).toEqual(snapshot('listening', 0));
});

it('clears a command failure when the stream delivers a healthy state again', async () => {
  jest.mocked(fetch).mockRejectedValueOnce(new Error('network unavailable'));
  const { result } = await renderHook(useSurface, { wrapper });
  await act(async () => {
    await result.current.sendCommand('stop-tts', 7);
  });
  expect(result.current.error).toBe('network unavailable');
  await act(() =>
    SurfaceStream.opened[0].emit(snapshot('idle', 0), 'snapshot'),
  );
  expect(result.current.error).toBeNull();
  expect(result.current.connected).toBe(true);
});

it('accepts a restarted server snapshot without allowing a pre-restart response to overwrite it', async () => {
  const pending = deferred<Response>();
  jest.mocked(fetch).mockReturnValueOnce(pending.promise);
  const { result } = await renderHook(useSurface, { wrapper });
  const oldStream = SurfaceStream.opened[0];
  await act(() => oldStream.emit(snapshot('speaking', 50), 'snapshot'));
  let action!: ReturnType<typeof result.current.sendCommand>;
  await act(() => {
    action = result.current.sendCommand('stop-tts', 7);
  });
  await act(() => {
    oldStream.onerror?.();
    jest.advanceTimersByTime(1000);
  });
  await act(() =>
    SurfaceStream.opened[1].emit(snapshot('listening', 0), 'snapshot'),
  );
  expect(result.current.snapshot).toEqual(snapshot('listening', 0));
  await act(async () => {
    pending.resolve(
      jsonResponse({
        command: 'stop-tts',
        accepted: true,
        snapshot: snapshot('idle', 51),
      }),
    );
    expect(await action).toBeNull();
  });
  expect(result.current.snapshot).toEqual(snapshot('listening', 0));
});

it('ignores late events from a replaced stream without disturbing the current connection', async () => {
  const { result } = await renderHook(useSurface, { wrapper });
  const previous = SurfaceStream.opened[0];
  await act(() => previous.emit(snapshot('speaking', 50), 'snapshot'));
  await act(() => {
    previous.onerror?.();
    jest.advanceTimersByTime(1000);
  });
  const current = SurfaceStream.opened[1];
  await act(() => current.emit(snapshot('listening', 0), 'snapshot'));

  await act(() => {
    previous.emit(snapshot('error', 99), 'snapshot');
    previous.onload?.();
    previous.onerror?.();
    jest.advanceTimersByTime(30000);
  });
  expect(result.current.snapshot).toEqual(snapshot('listening', 0));
  expect(current.aborted).toBe(false);
  expect(SurfaceStream.opened).toHaveLength(2);
});

it('stops a pending reconnect when the provider unmounts', async () => {
  const { unmount } = await renderHook(useSurface, { wrapper });
  const stream = SurfaceStream.opened[0];
  await act(() => stream.onerror?.());
  await unmount();
  await act(() => jest.advanceTimersByTime(30000));
  expect(stream.aborted).toBe(true);
  expect(SurfaceStream.opened).toHaveLength(1);
});
