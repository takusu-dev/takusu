jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => {}),
  },
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
  SafeAreaView: require('react-native').View,
}));
jest.mock('react-native-reanimated', () => {
  const React = require('react');
  const RN = require('react-native');
  return {
    __esModule: true,
    default: {
      View: RN.View,
      createAnimatedComponent: (component: unknown) => component,
    },
    useSharedValue: (value: unknown) => React.useRef({ value }).current,
    useAnimatedStyle: (callback: () => unknown) => callback(),
    withSpring: (value: unknown) => value,
  };
});

import { useState } from 'react';
import { Alert, Pressable, Text } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { AgentCompactPanel } from '@/src/components/AgentCompactPanel';
import { AgentClient } from '@/src/api/agentClient';
import type {
  ActionCapability,
  AgentStreamEvent,
  ApprovalRequest,
  Presentation,
  ProposalDecision,
} from '@/src/api/agentTypes';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const approval: ApprovalRequest = {
  id: 'approval-1',
  why: 'このタスクを完了します',
  warnings: [],
  inferred_fields: [],
  expires_at: '2099-01-01T00:00:00Z',
  changes: [
    {
      proposal_id: 'proposal-1',
      operation: 'complete',
      target_label: 'task #1',
      description: '資料確認を完了',
      before: null,
      after: null,
    },
  ],
};
const proposal: Presentation = { type: 'change_proposal', ...approval };
const completed: Presentation = {
  type: 'text',
  text: '資料確認を完了しました',
};
type Resolution = { approved: boolean; presentation?: Presentation };

// This fake is the remote agent boundary. The real compact panel and approval
// UI own the workflow; successful remote writes change this fake's task state.
class RemoteAgent {
  completedTasks = 0;
  streamedTurns = 0;
  authorizedWrites = 0;
  authorization = deferred<Presentation>();
  async authorizeAction(_capability: ActionCapability) {
    const presentation = await this.authorization.promise;
    this.authorizedWrites += 1;
    return presentation;
  }
  resolution: ReturnType<typeof deferred<Resolution>> | null = null;
  sessionCreation: ReturnType<typeof deferred<string>> | null = null;
  quickResponse: ReturnType<typeof deferred<Presentation>> | null = null;
  onStream: ((event: AgentStreamEvent) => void) | null = null;
  streamEnded = deferred<void>();
  async createSession() {
    return this.sessionCreation ? this.sessionCreation.promise : 'session-1';
  }
  async quickAction() {
    return this.quickResponse ? this.quickResponse.promise : proposal;
  }
  async getApproval() {
    return approval;
  }
  async resolveApproval(
    _sid: string,
    _id: string,
    approve: boolean,
    _key: string,
    decisions?: ProposalDecision[],
  ) {
    const allowed =
      approve && (decisions?.some((decision) => decision.approve) ?? true);
    const result = this.resolution
      ? await this.resolution.promise
      : { approved: allowed, presentation: allowed ? completed : undefined };
    if (result.approved) this.completedTasks += 1;
    return result;
  }
  async runTurnStream(
    _sid: string,
    _text: string,
    _key: string,
    onEvent: (event: AgentStreamEvent) => void,
  ) {
    this.streamedTurns += 1;
    this.onStream = onEvent;
    await this.streamEnded.promise;
  }
  client() {
    return this as unknown as AgentClient;
  }
}

function Harness({
  remote,
  surface,
}: {
  remote: RemoteAgent;
  surface?: boolean;
}) {
  const [visible, setVisible] = useState(true);
  const [refreshes, setRefreshes] = useState(0);
  const [completions, setCompletions] = useState(0);
  const client = remote.client();
  // Stable props: rerendering the surrounding screen must not create a new turn.
  const [spec] = useState(() => ({
    transcript: '資料を確認して',
    inputPath: 'screen' as const,
    onComplete: () => setCompletions((n) => n + 1),
  }));
  return (
    <>
      <Text>再取得 {refreshes}</Text>
      <Text>会話完了 {completions}</Text>
      <Pressable onPress={() => setVisible(true)}>
        <Text>再び開く</Text>
      </Pressable>
      <AgentCompactPanel
        visible={visible}
        onClose={() => setVisible(false)}
        agentClient={client}
        quickAction={
          surface
            ? undefined
            : {
                mode: 'complete',
                taskId: 'task-1',
                taskTitle: '資料確認',
                taskReference: '#1',
                onSuccess: async () => setRefreshes((n) => n + 1),
              }
        }
        surface={surface ? spec : undefined}
      />
    </>
  );
}

async function requestApproval(remote: RemoteAgent) {
  const view = await render(<Harness remote={remote} />);
  await fireEvent.press(view.getAllByText('完了').at(-1)!);
  await waitFor(() =>
    expect(view.getByText('以下の変更を承認しますか？')).toBeTruthy(),
  );
  return view;
}

afterEach(() => jest.restoreAllMocks());

it('applies an approved change and shows the server result before refreshing the caller', async () => {
  const remote = new RemoteAgent();
  const view = await requestApproval(remote);
  expect(remote.completedTasks).toBe(0);
  await fireEvent.press(view.getByText('承認'));
  await waitFor(() =>
    expect(view.getByText('資料確認を完了しました')).toBeTruthy(),
  );
  expect(remote.completedTasks).toBe(1);
  expect(view.getByText('再取得 1')).toBeTruthy();
});

it('denying a proposal never reports success or refreshes a completed task', async () => {
  const remote = new RemoteAgent();
  const view = await requestApproval(remote);
  await fireEvent.press(view.getAllByText('拒否')[0]);
  await waitFor(() =>
    expect(view.queryByText('以下の変更を承認しますか？')).toBeNull(),
  );
  expect(remote.completedTasks).toBe(0);
  expect(view.getByText('再取得 0')).toBeTruthy();
  expect(view.getByText('拒否しました')).toBeTruthy();
  expect(view.queryByText('承認しました')).toBeNull();
});

it('does not duplicate an approval while the server is still resolving it', async () => {
  const remote = new RemoteAgent();
  remote.resolution = deferred<Resolution>();
  const view = await requestApproval(remote);
  const button = view.getByText('承認');
  await fireEvent.press(button);
  // The deny path must not race an already-submitted positive decision either.
  await fireEvent.press(view.getAllByText('拒否').at(-1)!);
  await act(async () =>
    remote.resolution!.resolve({ approved: true, presentation: completed }),
  );
  await waitFor(() => expect(view.getByText('再取得 1')).toBeTruthy());
  expect(remote.completedTasks).toBe(1);
});

it('keeps a failed approval visible and retryable without reporting success', async () => {
  const alerts = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const remote = new RemoteAgent();
  remote.resolution = deferred<Resolution>();
  const view = await requestApproval(remote);
  await fireEvent.press(view.getByText('承認'));
  await act(async () =>
    remote.resolution!.reject(new Error('network offline')),
  );
  await waitFor(() => expect(alerts).toHaveBeenCalled());
  expect(view.getByText('以下の変更を承認しますか？')).toBeTruthy();
  expect(view.getByText('再取得 0')).toBeTruthy();
  expect(remote.completedTasks).toBe(0);
  remote.resolution = null;
  await fireEvent.press(view.getByText('承認'));
  await waitFor(() =>
    expect(view.getByText('資料確認を完了しました')).toBeTruthy(),
  );
  expect(remote.completedTasks).toBe(1);
});

it('closing an unsubmitted approval cancels the screen without executing the change', async () => {
  const remote = new RemoteAgent();
  const view = await requestApproval(remote);
  await fireEvent.press(view.getByLabelText('閉じる'));
  await fireEvent.press(view.getByText('再び開く'));
  expect(view.queryByText('以下の変更を承認しますか？')).toBeNull();
  expect(view.getByText('「資料確認」を完了しますか？')).toBeTruthy();
  expect(remote.completedTasks).toBe(0);
  expect(view.getByText('再取得 0')).toBeTruthy();
});

it('ignores a quick action response that arrives after closing and reopening', async () => {
  const remote = new RemoteAgent();
  remote.quickResponse = deferred<Presentation>();
  const view = await render(<Harness remote={remote} />);
  await fireEvent.press(view.getAllByText('完了').at(-1)!);
  await fireEvent.press(view.getByLabelText('閉じる'));
  await act(async () => remote.quickResponse!.resolve(completed));
  await fireEvent.press(view.getByText('再び開く'));
  expect(view.getByText('再取得 0')).toBeTruthy();
  expect(view.queryByText('資料確認を完了しました')).toBeNull();
  expect(view.getByText('「資料確認」を完了しますか？')).toBeTruthy();
});

it('ignores approval readback after the panel has closed', async () => {
  const remote = new RemoteAgent();
  remote.resolution = deferred<Resolution>();
  const view = await requestApproval(remote);
  await fireEvent.press(view.getByText('承認'));
  await fireEvent.press(view.getByLabelText('閉じる'));
  await act(async () =>
    remote.resolution!.resolve({ approved: true, presentation: completed }),
  );
  await fireEvent.press(view.getByText('再び開く'));
  expect(view.getByText('再取得 0')).toBeTruthy();
  expect(view.queryByText('資料確認を完了しました')).toBeNull();
});

it('does not submit a surface turn when session creation finishes after close', async () => {
  const remote = new RemoteAgent();
  remote.sessionCreation = deferred<string>();
  const view = await render(<Harness remote={remote} surface />);
  await fireEvent.press(view.getByLabelText('閉じる'));
  await act(async () => remote.sessionCreation!.resolve('late-session'));
  expect(remote.streamedTurns).toBe(0);
  expect(view.getByText('会話完了 0')).toBeTruthy();
});

it('does not execute a displayed capability twice while its response is pending', async () => {
  const remote = new RemoteAgent();
  const view = await render(<Harness remote={remote} surface />);
  await waitFor(() => expect(remote.onStream).not.toBeNull());
  const capability: ActionCapability = {
    id: 'one-shot-start',
    device_id: 'mobile',
    task_id: 'task-1',
    action: 'start',
    input_path: 'screen_capability',
    expires_at: '2099-01-01T00:00:00Z',
    one_shot: true,
  };
  await act(async () => {
    remote.onStream!({
      type: 'Done',
      data: {
        text: '開始しますか',
        changes: [],
        schedule_dirty: false,
        approval_request: null,
        presentation: {
          type: 'check_in',
          question: '次のタスクを開始しますか？',
          act: {
            title: '行動',
            actions: [
              { id: 'start', label: '開始する', kind: 'immediate', capability },
            ],
          },
          shift: {
            title: '調整',
            actions: [{ id: 'panel', label: '調整する', kind: 'panel' }],
          },
        },
      },
    });
    remote.streamEnded.resolve();
  });
  await fireEvent.press(view.getByText('開始する'));
  await fireEvent.press(view.getByText('開始する'));
  await act(async () =>
    remote.authorization.resolve({ type: 'text', text: '開始済みです' }),
  );
  await waitFor(() => expect(view.getByText('開始済みです')).toBeTruthy());
  expect(remote.authorizedWrites).toBe(1);
});

it('does not deliver stream errors or completion callbacks after closing', async () => {
  const remote = new RemoteAgent();
  const view = await render(<Harness remote={remote} surface />);
  await waitFor(() => expect(remote.onStream).not.toBeNull());
  await fireEvent.press(view.getByLabelText('閉じる'));
  await act(async () => {
    remote.onStream!({ type: 'Error', data: '古い通信の失敗' });
    remote.onStream!({
      type: 'Done',
      data: {
        text: '古い会話の応答',
        changes: [],
        schedule_dirty: false,
        approval_request: null,
      },
    });
    remote.streamEnded.resolve();
  });
  expect(view.getByText('会話完了 0')).toBeTruthy();
  expect(view.queryByText('古い通信の失敗')).toBeNull();
  expect(view.queryByText('古い会話の応答')).toBeNull();
});

it('shows a stream communication failure rather than leaving the panel busy forever', async () => {
  const remote = new RemoteAgent();
  const view = await render(<Harness remote={remote} surface />);
  await waitFor(() => expect(remote.onStream).not.toBeNull());
  await act(async () =>
    remote.streamEnded.reject(new Error('connection lost')),
  );
  expect(view.getByText('エラー')).toBeTruthy();
  expect(view.getByText('connection lost')).toBeTruthy();
  expect(view.getByLabelText('閉じる')).toBeTruthy();
  expect(view.getByText('会話完了 0')).toBeTruthy();
});
