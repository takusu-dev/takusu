// Exercise the real handler and scheduler together. Only native/HTTP boundaries
// are replaced: assertions describe task state and the notification tray/queue.
jest.resetModules();

jest.doMock('@react-native-async-storage/async-storage', () => ({
  getItem: async () => null,
}));
jest.doMock('@sentry/react-native', () => ({
  withScope: (cb: (scope: any) => void) =>
    cb({ setTag: () => {}, setExtra: () => {} }),
  captureException: jest.fn(),
}));
jest.doMock('expo-linking', () => ({
  createURL: (path: string, { queryParams }: any) =>
    `takusu://${path}?taskId=${encodeURIComponent(queryParams.taskId)}`,
  openURL: jest.fn(),
}));

const tray = new Map<string, any>();
const pending = new Map<string, any>();
let sequence = 0;
jest.doMock('expo-notifications', () => ({
  getPresentedNotificationsAsync: async () => [...tray.values()],
  dismissNotificationAsync: async (id: string) => tray.delete(id),
  getAllScheduledNotificationsAsync: async () => [...pending.values()],
  cancelScheduledNotificationAsync: async (id: string) => pending.delete(id),
  scheduleNotificationAsync: async (request: any) => {
    const identifier = `result-${++sequence}`;
    tray.set(identifier, { request: { identifier, ...request } });
    return identifier;
  },
}));

const {
  handleActionButtonResponse,
} = require('@/src/notifications/actionHandler');
const {
  ACTION_START,
  ACTION_DONE,
  ACTION_CANCEL,
  ACTION_RESCHEDULE,
  CATEGORY_TASK_START,
} = require('@/src/notifications/categories');
const { CHANNELS } = require('@/src/notifications/channels');
const { captureException } = require('@sentry/react-native');
const Linking = require('expo-linking');

const capability = {
  id: 'start-capability',
  action: 'start',
  device_id: 'mobile',
  task_id: 'task-1',
  expires_at: '2026-11-14T10:00:00Z',
  input_path: 'notification_capability',
  one_shot: true,
};

function response(actionIdentifier: string, card = false, cap = capability) {
  return {
    actionIdentifier,
    notification: {
      request: {
        identifier: 'start-1',
        content: {
          title: '実行中: 設計',
          data: {
            taskId: 'task-1',
            ...(card
              ? {
                  check_in: {
                    type: 'check_in',
                    question: '開始しますか？',
                    act: {
                      title: '行動',
                      actions: [
                        {
                          id: 'translated-id',
                          label: 'Begin',
                          kind: 'immediate',
                          capability: cap,
                        },
                      ],
                    },
                    shift: {
                      title: '変更',
                      actions: [
                        { id: 'different-id', label: 'Adjust', kind: 'panel' },
                      ],
                    },
                  },
                }
              : {}),
          },
        },
      },
    },
  };
}

function seed() {
  for (const id of ['start-1', 'progress-1', 'other']) {
    const taskId = id === 'other' ? 'task-2' : 'task-1';
    tray.set(id, {
      request: { identifier: id, content: { data: { taskId } } },
    });
    pending.set(id, {
      identifier: id,
      content: {
        data: { taskId },
        categoryIdentifier:
          id === 'progress-1' ? 'end-time' : CATEGORY_TASK_START,
      },
    });
  }
}

function visibleFor(taskId: string) {
  return [...tray.values()].filter(
    (n) => n.request.content.data.taskId === taskId,
  );
}

function setup() {
  const task = { id: 'task-1', title: '設計', status: 'scheduled' };
  const client = {
    updateTask: async (id: string, update: any) => {
      if (id !== task.id) throw new Error('wrong task');
      Object.assign(task, update);
    },
    getTask: async (id: string) => {
      if (id !== task.id) throw new Error('wrong task');
      return { ...task };
    },
  };
  const options = {
    client,
    inProgressNotifications: true,
    color: '#123456',
    haptic: { medium: () => {}, success: () => {}, warning: () => {} },
  };
  return { task, client, options };
}

beforeEach(() => {
  tray.clear();
  pending.clear();
  sequence = 0;
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  seed();
});
afterEach(() => jest.restoreAllMocks());

it('starts a task through its capability and replaces only its start reminders with an ongoing card', async () => {
  const { task, options } = setup();
  // This fake is an authorization boundary, not a stand-in for the handler:
  // changing the request to anything other than the exact capability is rejected.
  const agentClient = {
    executeAuthorizeAction: async (value: unknown) => {
      expect(value).toEqual(capability);
      task.status = 'in_progress';
    },
  };
  expect(
    await handleActionButtonResponse(response(ACTION_START, true), {
      ...options,
      agentClient,
    }),
  ).toBe(true);
  expect(task.status).toBe('in_progress');
  expect([...pending.keys()].sort()).toEqual(['other', 'progress-1']);
  expect(visibleFor('task-1')).toHaveLength(1);
  expect(visibleFor('task-1')[0].request).toMatchObject({
    content: { title: '実行中: 設計', sticky: true, color: '#123456' },
    trigger: { channelId: CHANNELS.taskInProgress },
  });
  expect(visibleFor('task-2')).toHaveLength(1);
});

it('does not downgrade a rejected capability to a direct task update or show false success', async () => {
  const { task, options } = setup();
  const error = new Error('expired capability');
  await handleActionButtonResponse(response(ACTION_START, true), {
    ...options,
    agentClient: {
      executeAuthorizeAction: async () => {
        throw error;
      },
    },
  });
  expect(task.status).toBe('scheduled');
  expect([...tray.keys()].sort()).toEqual(['other', 'progress-1', 'start-1']);
  expect([...pending.keys()].sort()).toEqual([
    'other',
    'progress-1',
    'start-1',
  ]);
  expect(captureException).toHaveBeenCalledWith(error);
});

it.each(['task', 'action'])(
  'ignores a capability bound to the wrong %s without changing any task',
  async (mismatch) => {
    const { task, options } = setup();
    const wrong = {
      ...capability,
      ...(mismatch === 'task' ? { task_id: 'task-2' } : { action: 'complete' }),
    };
    await handleActionButtonResponse(response(ACTION_START, true, wrong), {
      ...options,
      agentClient: {
        executeAuthorizeAction: async () => {
          task.status = 'in_progress';
        },
      },
    });
    expect(task.status).toBe('scheduled');
    expect([...pending.keys()].sort()).toEqual([
      'other',
      'progress-1',
      'start-1',
    ]);
    expect([...tray.keys()].sort()).toEqual(['other', 'progress-1', 'start-1']);
  },
);

it('leaves a capability notification untouched when no authorization service is available', async () => {
  const { task, options } = setup();
  await handleActionButtonResponse(response(ACTION_START, true), options);
  expect(task.status).toBe('scheduled');
  expect(visibleFor('task-1')).toHaveLength(2);
  expect(pending.size).toBe(3);
});

it('starts plain reminders without creating an ongoing card when that setting is off', async () => {
  const { task, options } = setup();
  await handleActionButtonResponse(response(ACTION_START), {
    ...options,
    inProgressNotifications: false,
  });
  expect(task.status).toBe('in_progress');
  expect(visibleFor('task-1')).toHaveLength(0);
  expect([...pending.keys()].sort()).toEqual(['other', 'progress-1']);
  expect(visibleFor('task-2')).toHaveLength(1);
});

it.each([
  [ACTION_DONE, 'completed'],
  [ACTION_CANCEL, 'skipped'],
])(
  'finishes %s and removes only that task’s obsolete reminders',
  async (action, status) => {
    const { task, options } = setup();
    await handleActionButtonResponse(response(action), options);
    expect(task.status).toBe(status);
    expect([...pending.keys()]).toEqual(['other']);
    const result = visibleFor('task-1');
    expect(result).toHaveLength(1);
    expect(result[0].request.content).toMatchObject({
      title:
        status === 'completed'
          ? 'タスクを完了しました'
          : 'タスクをスキップしました',
      body: `「設計」を${status === 'completed' ? '完了' : 'スキップ'}しました`,
    });
    expect(visibleFor('task-2')).toHaveLength(1);
  },
);

it('keeps reminders and does not announce completion if the task update fails', async () => {
  const { task, options } = setup();
  options.client.updateTask = async () => {
    throw new Error('offline');
  };
  await handleActionButtonResponse(response(ACTION_DONE), options);
  expect(task.status).toBe('scheduled');
  expect([...pending.keys()].sort()).toEqual([
    'other',
    'progress-1',
    'start-1',
  ]);
  expect([...tray.keys()].sort()).toEqual(['other', 'progress-1', 'start-1']);
});

it('opens rescheduling without changing task state or consuming its reminders', async () => {
  const { task, options } = setup();
  await handleActionButtonResponse(response(ACTION_RESCHEDULE, true), options);
  expect(Linking.openURL).toHaveBeenCalledWith(
    'takusu:///reschedule?taskId=task-1',
  );
  expect(task.status).toBe('scheduled');
  expect(pending.size).toBe(3);
});

it('leaves tasks and notifications untouched for unrelated taps', async () => {
  const { task, options } = setup();
  expect(await handleActionButtonResponse(response('unknown'), options)).toBe(
    false,
  );
  expect(task.status).toBe('scheduled');
  expect(pending.size).toBe(3);
  expect(tray.size).toBe(3);
});
