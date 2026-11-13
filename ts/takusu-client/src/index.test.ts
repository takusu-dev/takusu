import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TakusuClient,
  parseDepends,
  parseDependsOn,
  parseSchedule,
} from './index';

describe('parse helpers', () => {
  it('parseDepends parses a JSON array', () => {
    expect(parseDepends('["a","b"]')).toEqual(['a', 'b']);
  });

  it('parseDepends returns [] on invalid JSON', () => {
    expect(parseDepends('not json')).toEqual([]);
  });

  it('parseDependsOn parses a JSON array', () => {
    expect(parseDependsOn('["s1"]')).toEqual(['s1']);
  });

  it('parseSchedule parses a JSON array of entries', () => {
    const json = JSON.stringify([{ task_id: 't', start_at: 'a', end_at: 'b' }]);
    expect(parseSchedule(json)).toEqual([
      { task_id: 't', start_at: 'a', end_at: 'b' },
    ]);
  });
});

// Model the remote boundary, not TakusuClient's private request helper. An
// incorrect method, credentials or URL gets an HTTP failure, not canned success.
function serve(handler: (request: Request) => Response): void {
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    Promise.resolve(handler(new Request(url, init))),
  );
}

describe('TakusuClient HTTP contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads coverage from the authenticated coverage resource', async () => {
    const coverage = {
      state: 'today_covered',
      schedule_revision: 7,
      confirmations: [],
      unsettled_intervals: [],
      unclassified_gaps: [],
    };
    serve((request) => {
      const url = new URL(request.url);
      if (request.headers.get('Authorization') !== 'Bearer tok') {
        return new Response('unauthorized', { status: 401 });
      }
      if (request.method !== 'GET' || url.pathname !== '/api/coverage') {
        return new Response('not found', { status: 404 });
      }
      return Response.json(coverage);
    });

    const client = new TakusuClient('http://localhost:3000///', 'tok');
    expect(await client.getCoverageEvaluation()).toEqual(coverage);
  });

  it('preserves HTTP failure details instead of returning an empty coverage', async () => {
    serve(() => new Response('storage unavailable', { status: 503 }));
    const client = new TakusuClient('http://localhost:3000', 'tok');
    await expect(client.getCoverageEvaluation()).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      body: 'storage unavailable',
    });
  });

  it('keeps search text and false query values intact over HTTP', async () => {
    const search = '資料 & status:completed + #1?';
    const result = [{ id: 'matched-task', title: '資料' }];
    serve((request) => {
      const url = new URL(request.url);
      const query = url.searchParams;
      if (request.headers.get('Authorization') !== 'Bearer tok') {
        return new Response('unauthorized', { status: 401 });
      }
      if (
        request.method !== 'GET' ||
        url.pathname !== '/api/tasks' ||
        query.get('q') !== search ||
        query.get('status') !== 'pending' ||
        query.get('no_overdue') !== 'false' ||
        query.getAll('status').length !== 1
      ) {
        return new Response('invalid task query', { status: 400 });
      }
      return Response.json(result);
    });

    const client = new TakusuClient('http://localhost:3000', 'tok');
    expect(
      await client.listTasks({
        q: search,
        status: 'pending',
        no_overdue: false,
      }),
    ).toEqual(result);
  });

  it('accepts a successful deletion with no response body', async () => {
    let exists = true;
    serve((request) => {
      if (
        request.method !== 'DELETE' ||
        new URL(request.url).pathname !== '/api/tasks/task-1'
      ) {
        return new Response('not found', { status: 404 });
      }
      exists = false;
      return new Response(null, { status: 204 });
    });
    const client = new TakusuClient('http://localhost:3000', 'tok');
    await expect(client.deleteTask('task-1')).resolves.toBeUndefined();
    expect(exists).toBe(false);
  });
});
