import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AgentClient } from './agentClient';
import { DEFAULT_PORT, useServer } from './ServerProvider';
import type {
  SurfaceAudioCallback,
  SurfaceCommand,
  SurfaceCommandResponse,
  SurfaceEvent,
  SurfaceSnapshot,
} from './agentTypes';

function surfaceEventToSnapshot(event: SurfaceEvent): SurfaceSnapshot {
  const { type: _type, ...snapshot } = event;
  return snapshot as SurfaceSnapshot;
}

interface SurfaceContextValue {
  /** Latest device-scoped surface snapshot, or null before the first event. */
  snapshot: SurfaceSnapshot | null;
  /** Agent client bound to the local server, or null when not ready. */
  agentClient: AgentClient | null;
  /** Null means unavailable, failed, or superseded by another connection. */
  sendCommand(
    command: SurfaceCommand,
    operationId?: number,
  ): Promise<SurfaceCommandResponse | null>;
  /** Report an audio lifecycle callback to the shared surface state machine. */
  reportAudio(
    callback: SurfaceAudioCallback,
    operationId?: number,
  ): Promise<SurfaceSnapshot | null>;
  /** True after a snapshot arrives on the active subscription. */
  connected: boolean;
  error: string | null;
}

const SurfaceContext = createContext<SurfaceContextValue>({
  snapshot: null,
  agentClient: null,
  sendCommand: async () => null,
  reportAudio: async () => null,
  connected: false,
  error: null,
});

export function useSurface(): SurfaceContextValue {
  return useContext(SurfaceContext);
}

interface SurfaceConnection {
  client: AgentClient;
  active: boolean;
  revision: number;
  epoch: number;
}

/** Share the explicit conversation's device-scoped surface and audio lifecycle. */
export function SurfaceProvider({ children }: { children: ReactNode }) {
  const { workersToken } = useServer();
  const agentClient = useMemo<AgentClient | null>(() => {
    if (!workersToken) return null;
    return new AgentClient(`http://127.0.0.1:${DEFAULT_PORT}`, workersToken);
  }, [workersToken]);

  const [snapshot, setSnapshot] = useState<SurfaceSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connectionRef = useRef<SurfaceConnection | null>(null);

  const isCurrent = useCallback(
    (connection: SurfaceConnection, epoch?: number) =>
      connection.active &&
      connectionRef.current === connection &&
      (epoch === undefined || connection.epoch === epoch),
    [],
  );

  const applySnapshot = useCallback(
    (
      connection: SurfaceConnection,
      next: SurfaceSnapshot,
      authoritative = false,
    ) => {
      if (!isCurrent(connection)) return;
      if (next.revision < connection.revision) {
        if (!authoritative) return;
        // A reconnect snapshot can come from a restarted server. Revisions may
        // restart at zero, but responses sent to its predecessor must not win.
        connection.epoch += 1;
      }
      connection.revision = next.revision;
      setSnapshot(next);
      setError(null);
    },
    [isCurrent],
  );

  useEffect(() => {
    setSnapshot(null);
    setConnected(false);
    setError(null);
    if (!agentClient) return;

    const connection: SurfaceConnection = {
      client: agentClient,
      active: true,
      revision: -1,
      epoch: 0,
    };
    connectionRef.current = connection;
    const unsubscribe = agentClient.subscribeSurface((event: SurfaceEvent) => {
      if (!isCurrent(connection)) return;
      applySnapshot(
        connection,
        surfaceEventToSnapshot(event),
        event.type === 'snapshot',
      );
      setConnected(true);
    });

    return () => {
      connection.active = false;
      if (connectionRef.current === connection) connectionRef.current = null;
      unsubscribe();
    };
  }, [agentClient, applySnapshot, isCurrent]);

  const sendCommand = useCallback(
    async (
      command: SurfaceCommand,
      operationId?: number,
    ): Promise<SurfaceCommandResponse | null> => {
      const connection = connectionRef.current;
      if (
        !agentClient ||
        !connection ||
        connection.client !== agentClient ||
        !isCurrent(connection)
      )
        return null;
      const epoch = connection.epoch;
      try {
        const response = await agentClient.sendSurfaceCommand(
          command,
          operationId,
        );
        if (!isCurrent(connection, epoch)) return null;
        // SSE and HTTP race independently: only a newer/equal response can alter
        // the visible state, even if the older command was itself accepted.
        applySnapshot(connection, response.snapshot);
        return response;
      } catch (e) {
        if (isCurrent(connection, epoch))
          setError(e instanceof Error ? e.message : String(e));
        return null;
      }
    },
    [agentClient, applySnapshot, isCurrent],
  );

  const reportAudio = useCallback(
    async (
      callback: SurfaceAudioCallback,
      operationId?: number,
    ): Promise<SurfaceSnapshot | null> => {
      const connection = connectionRef.current;
      if (
        !agentClient ||
        !connection ||
        connection.client !== agentClient ||
        !isCurrent(connection)
      )
        return null;
      const epoch = connection.epoch;
      try {
        const next = await agentClient.reportSurfaceAudio(
          callback,
          operationId,
        );
        if (!isCurrent(connection, epoch)) return null;
        applySnapshot(connection, next);
        return next;
      } catch (e) {
        if (isCurrent(connection, epoch))
          setError(e instanceof Error ? e.message : String(e));
        return null;
      }
    },
    [agentClient, applySnapshot, isCurrent],
  );

  const value = useMemo<SurfaceContextValue>(
    () => ({
      snapshot,
      agentClient,
      sendCommand,
      reportAudio,
      connected,
      error,
    }),
    [snapshot, agentClient, sendCommand, reportAudio, connected, error],
  );

  return (
    <SurfaceContext.Provider value={value}>{children}</SurfaceContext.Provider>
  );
}
