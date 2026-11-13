// Deliver through the registered native task and the real foreground handler,
// rather than asserting that backgroundTask calls a mocked internal function.
jest.resetModules();
const tasks = new Map<string, (payload: any) => Promise<void>>();
let registeredTask = '';
let taskStatus = 'in_progress';
const tray = new Map<string, any>();
let settingsError: Error | undefined;
let readyError: Error | undefined;
let releaseReady: (() => void) | undefined;
let readiness: Promise<void>;
let credentials = { workersUrl: 'https://example.com', workersToken: 'token' };

jest.doMock('expo-task-manager', () => ({
  defineTask: (name: string, executor: (payload: any) => Promise<void>) =>
    tasks.set(name, executor),
}));
jest.doMock('expo-notifications', () => ({
  registerTaskAsync: async (name: string) => {
    registeredTask = name;
  },
  getPresentedNotificationsAsync: async () => [...tray.values()],
  dismissNotificationAsync: async (id: string) => tray.delete(id),
  getAllScheduledNotificationsAsync: async () => [],
  cancelScheduledNotificationAsync: async () => {},
  scheduleNotificationAsync: async (request: any) => {
    tray.set('result', { request: { identifier: 'result', ...request } });
    return 'result';
  },
}));
jest.doMock('@react-native-async-storage/async-storage', () => ({
  getItem: async () => null,
}));
jest.doMock('@sentry/react-native', () => ({
  withScope: (cb: (scope: any) => void) =>
    cb({ setTag: () => {}, setExtra: () => {} }),
  captureException: jest.fn(),
}));
jest.doMock('@/src/api/settingsStore', () => ({
  loadSettings: async () => {
    if (settingsError) throw settingsError;
    return {
      ...credentials,
      notifications: { inProgress: true },
      theme: 'dark',
    };
  },
}));
jest.doMock('@/src/api/server', () => ({
  ensureLocalServer: () => ({
    baseUrl: 'http://127.0.0.1:3838',
    updateTask: async (taskId: string, update: any) => {
      if (taskId !== 'task-1') throw new Error('wrong task');
      taskStatus = update.status;
    },
  }),
  waitForLocalServerReady: async () => {
    if (readyError) throw readyError;
    await readiness;
  },
}));
const backgroundTask = require('@/src/notifications/backgroundTask');
const { captureException } = require('@sentry/react-native');
const { ACTION_CANCEL } = require('@/src/notifications/categories');
const { DARK_COLORS } = require('@/src/theme');

function deliver(data: unknown) {
  if (registeredTask !== backgroundTask.BACKGROUND_NOTIFICATION_TASK) {
    throw new Error(
      'notification task is not registered with the native runtime',
    );
  }
  const executor = tasks.get(registeredTask);
  if (!executor) throw new Error('native registration has no executable task');
  return executor({ data });
}
function response(actionIdentifier = ACTION_CANCEL) {
  return {
    actionIdentifier,
    notification: {
      request: {
        identifier: 'ongoing',
        content: { title: '実行中: 設計', data: { taskId: 'task-1' } },
      },
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  taskStatus = 'in_progress';
  settingsError = undefined;
  readyError = undefined;
  releaseReady = undefined;
  readiness = Promise.resolve();
  credentials = { workersUrl: 'https://example.com', workersToken: 'token' };
  tray.clear();
  tray.set('ongoing', response().notification);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('waits for server readiness before applying the task action and leaves a visible themed result', async () => {
  readiness = new Promise<void>((resolve) => {
    releaseReady = resolve;
  });
  const delivery = deliver(response());
  await jest.advanceTimersByTimeAsync(0);
  expect(taskStatus).toBe('in_progress');
  expect([...tray.keys()]).toEqual(['ongoing']);
  releaseReady!();
  await delivery;
  expect(taskStatus).toBe('skipped');
  expect([...tray.keys()]).toEqual(['result']);
  expect(tray.get('result').request.content).toMatchObject({
    title: 'タスクをスキップしました',
    body: '「設計」をスキップしました',
    color: DARK_COLORS.brandLight,
  });
});

it('survives unavailable startup without changing the task or announcing success', async () => {
  readyError = new Error('server unavailable');
  const delivery = deliver(response());
  await jest.runAllTimersAsync();
  await delivery;
  expect(taskStatus).toBe('in_progress');
  expect([...tray.keys()]).toEqual(['ongoing']);
  expect(captureException).toHaveBeenCalledWith(readyError);
});

it('contains settings loading failures so the native background delivery does not reject', async () => {
  settingsError = new Error('storage unavailable');
  await expect(deliver(response())).resolves.toBeUndefined();
  expect(taskStatus).toBe('in_progress');
  expect([...tray.keys()]).toEqual(['ongoing']);
  expect(captureException).toHaveBeenCalledWith(settingsError);
});

it.each([
  null,
  { data: { dataString: '{}' }, notification: null },
  response('unknown'),
])('does not act on a non-action delivery %#', async (data) => {
  await deliver(data);
  expect(taskStatus).toBe('in_progress');
  expect([...tray.keys()]).toEqual(['ongoing']);
});

it.each(['workersUrl', 'workersToken'])(
  'does not mutate a task without %s',
  async (key) => {
    credentials = { ...credentials, [key]: '' };
    await deliver(response());
    expect(taskStatus).toBe('in_progress');
    expect([...tray.keys()]).toEqual(['ongoing']);
  },
);
