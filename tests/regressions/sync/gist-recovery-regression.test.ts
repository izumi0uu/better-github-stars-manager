import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { afterAll, afterEach, describe, it } from 'vitest';
import {
  GIST_ALREADY_BOUND,
  GIST_BACKUP_INVALID,
  GIST_BIND_FAILED,
  GIST_BIND_INVALID,
  GIST_ID_INVALID,
  GIST_NO_TOKEN,
  GIST_NOT_BOUND,
  GIST_PULL_REQUIRED,
  GIST_PUSH_FAILED,
} from '../../../src/api/errors';
import type { GistPayload } from '../../../src/types';
import { createChromeMock, response } from '../../helpers/chrome-mock';

const chromeMock = createChromeMock();
(globalThis as { chrome?: unknown }).chrome = chromeMock.api;

const originalFetch = globalThis.fetch;

// These modules read chrome.storage during initialization; the mock above must exist first.
const { authStore } = await import('../../../src/auth/auth-store');
const { gistTagStore } = await import('../../../src/sync/gist-tag-store');
const { idbTagStore, resetDirtyForDev, snapshotDirty, snapshotDirtyForPush } = await import('../../../src/storage/idb-tag-store');
const { db } = await import('../../../src/storage/db');

async function resetState() {
  await db.delete();
  await db.open();
  await authStore.clearToken();
  resetDirtyForDev();
  await authStore.update({
    gistId: null,
    gistSyncCursor: null,
    username: null,
    avatarUrl: null,
    displayName: null,
    seenOnboarding: false,
    seenTooltips: 0,
  });
}


function parsePatchedPayload(init: RequestInit | undefined): GistPayload {
  const bodyText = init?.body;
  if (typeof bodyText !== 'string') throw new TypeError('expected JSON request body');
  const body = JSON.parse(bodyText) as { files: Record<string, { content: string }> };
  const file = body.files['better-github-stars-manager-tags.json'];
  assert.ok(file);
  return JSON.parse(file.content) as GistPayload;
}

function boundGist(payload: unknown = { v: 2, exportedAt: '2026-06-24T12:00:00.000Z', tags: {}, tagMeta: {} }) {
  return response(200, {
    id: 'bound-gist', public: false, owner: { login: 'octocat' },
    files: { 'better-github-stars-manager-tags.json': { content: JSON.stringify(payload) } },
  });
}

function gistGet(payload: unknown): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url.endsWith('/gists/bound-gist') && method === 'GET') {
      return boundGist(payload);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

async function storeSyntheticToken() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url.endsWith('/user') && method === 'GET') return response(200, { login: 'octocat', avatar_url: null, name: 'OctoCat' });
    if (url.includes('/user/starred?per_page=1&page=1') && method === 'GET') return response(200, []);
    if (url.endsWith('/gists') && method === 'POST') return response(201, { id: 'probe-gist' });
    if (url.endsWith('/gists/probe-gist') && method === 'DELETE') return response(204);
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
  await authStore.setToken('github_pat_gist_regression');
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await db.close();
});

describe('Binding an existing sync Gist', () => {
  const id = 'abcdef0123456789abcdef0123456789';
  const file = 'better-github-stars-manager-tags.json';
  const mtime = '2026-06-24T12:00:00.000Z';
  const snapshot = {
    v: 2, exportedAt: mtime,
    tags: {
      'owner/remote': {
        manualTags: ['topic'], autoTags: [], dismissedAutoTags: [],
        manualTagsMtime: mtime, autoTagsMtime: mtime, dismissedAutoTagsMtime: mtime,
        notes: 'remote', mtime,
      },
    },
    tagMeta: { topic: { color: null, dimension: null, mtime } },
  } satisfies GistPayload;
  const gist = {
    id, owner: { login: 'Octocat' }, public: false,
    files: { [file]: { content: JSON.stringify(snapshot) } },
  };

  it('validates without merging or uploading, then reuses the same Gist for Pull and Push', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistSyncCursor: mtime });
    await idbTagStore.setTags('owner/local', ['local']);
    const requests: string[] = [];
    const uploads: GistPayload[] = [];
    globalThis.fetch = async (url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'PATCH') uploads.push(parsePatchedPayload(init));
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer github_pat_gist_regression');
      return response(200, gist);
    };

    assert.deepEqual(await gistTagStore.bind(` ${id.toUpperCase()} `, 'Octocat'), { gistId: id });
    const get = `GET https://api.github.com/gists/${id}`;
    assert.deepEqual(requests, [get]);
    const config = await authStore.getConfig();
    assert.equal(config.gistId, id);
    assert.equal(config.gistSyncCursor, null);
    assert.equal(await db.tags.get('owner/remote'), undefined);
    assert.equal(await db.tagMeta.count(), 0);
    assert.equal(await db.tagDirtyOutbox.count(), 1);

    resetDirtyForDev();
    await assert.rejects(idbTagStore.syncPush(), { message: GIST_PULL_REQUIRED });
    assert.deepEqual(requests, [get]);
    assert.equal(await db.tagDirtyOutbox.count(), 1);

    assert.deepEqual(await idbTagStore.syncPull(), { merged: 2, total: 2, missing: false });
    assert.equal((await db.tags.get('owner/remote'))?.notes, 'remote');
    assert.equal((await db.tagMeta.get('topic'))?.mtime, mtime);
    assert.equal((await idbTagStore.syncPush()).recreated, false);
    assert.deepEqual(requests, [get, get, get, `PATCH https://api.github.com/gists/${id}`]);
    assert.deepEqual(Object.keys(uploads[0].tags).sort(), ['owner/local', 'owner/remote']);
    assert.equal(uploads[0].tagMeta.topic.mtime, mtime);
  });

  it('keeps Push locked until the entire linked backup has been read and merged', async () => {
    await resetState();
    await storeSyntheticToken();
    const methods: string[] = [];
    let remote: unknown = gist;
    globalThis.fetch = async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      return response(200, remote);
    };
    await gistTagStore.bind(id, 'octocat');
    await assert.rejects(idbTagStore.syncPush(), { message: GIST_PULL_REQUIRED });
    await idbTagStore.setNotes('owner/local', 'keep');
    const withContent = (content: string) => ({ ...gist, files: { [file]: { content } } });
    for (const invalid of [
      { ...gist, files: {} },
      { ...gist, truncated: true },
      { ...gist, files: { [file]: { ...gist.files[file], truncated: true } } },
      { ...gist, owner: { login: 'other-account' } },
      { ...gist, public: true },
      withContent(''),
      withContent('{'),
      withContent(JSON.stringify({ ...snapshot, v: 3 })),
      withContent(JSON.stringify({ ...snapshot, tags: [] })),
      withContent(JSON.stringify({ ...snapshot, tagMeta: null })),
      withContent(JSON.stringify({ ...snapshot, tags: { 'owner/bad': {} } })),
    ]) {
      remote = invalid;
      await assert.rejects(idbTagStore.syncPull(), { message: GIST_BACKUP_INVALID });
      await assert.rejects(idbTagStore.syncPush(), { message: GIST_PULL_REQUIRED });
    }
    assert.equal(await db.tags.get('owner/remote'), undefined);
    assert.equal(await db.tagMeta.count(), 0);
    assert.equal(await db.tagDirtyOutbox.count(), 1);
    assert.deepEqual([...new Set(methods)], ['GET']);

    remote = withContent(JSON.stringify({ ...snapshot, tags: {}, tagMeta: {} }));
    assert.deepEqual(await idbTagStore.syncPull(), { merged: 0, total: 0, missing: false });
    assert.equal((await idbTagStore.syncPush()).pushed, 1);
    assert.equal(methods.at(-1), 'PATCH');
  });

  it('rejects an unreadable backup on both Pull and Push after recovery', async () => {
    await resetState();
    await storeSyntheticToken();
    globalThis.fetch = async () => response(200, gist);
    await gistTagStore.bind(id, 'octocat');
    await idbTagStore.syncPull();
    await idbTagStore.setNotes('owner/local', 'keep');
    globalThis.fetch = async (_url, init) => {
      assert.equal(init?.method ?? 'GET', 'GET');
      return response(200, { ...gist, files: { [file]: { content: '{' } } });
    };
    await assert.rejects(idbTagStore.syncPull(), { message: GIST_BACKUP_INVALID });
    await assert.rejects(idbTagStore.syncPush(), { message: GIST_BACKUP_INVALID });
    assert.equal(await db.tagDirtyOutbox.count(), 1);
  });

  it('does not unlock the linked backup when saving recovery completion fails', async () => {
    await resetState();
    await storeSyntheticToken();
    globalThis.fetch = async () => response(200, gist);
    await gistTagStore.bind(id, 'octocat');
    chromeMock.rejectNextSet(new Error('storage unavailable'));
    await assert.rejects(idbTagStore.syncPull(), { message: 'storage unavailable' });
    await assert.rejects(idbTagStore.syncPush(), { message: GIST_PULL_REQUIRED });
    assert.deepEqual(await idbTagStore.syncPull(), { merged: 0, total: 2, missing: false });
    assert.equal((await idbTagStore.syncPush()).pushed, 0);
  });

  it('accepts a released v1 snapshot', async () => {
    await resetState();
    await storeSyntheticToken();
    const payload: GistPayload = {
      v: 1, exportedAt: mtime, tagMeta: {},
      tags: { 'owner/legacy': { tags: ['alpha'], notes: '', mtime } },
    };
    globalThis.fetch = async () => response(200, { ...gist, files: { [file]: { content: JSON.stringify(payload) } } });
    await gistTagStore.bind(id, 'octocat');
    assert.equal((await authStore.getConfig()).gistId, id);
    assert.deepEqual(await idbTagStore.syncPull(), { merged: 1, total: 1, missing: false });
    assert.deepEqual((await db.tags.get('owner/legacy'))?.manualTags, ['alpha']);
    assert.equal((await idbTagStore.syncPush()).recreated, false);
  });

  it('clears the recovery requirement if the linked Gist disappears before the first Pull', async () => {
    await resetState();
    await storeSyntheticToken();
    globalThis.fetch = async () => response(200, gist);
    await gistTagStore.bind(id, 'octocat');
    globalThis.fetch = async () => response(404);
    assert.deepEqual(await idbTagStore.syncPull(), { merged: 0, total: 0, missing: true });
    const config = await authStore.getConfig();
    assert.equal(config.gistId, null);
    assert.equal(config.gistPendingPullId, null);

    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      return init?.method === 'POST' ? response(201, { id: 'fresh-gist' }) : response(200, {});
    };
    assert.equal((await idbTagStore.syncPush()).recreated, true);
    assert.deepEqual(methods, ['POST', 'PATCH']);
  });

  it('rejects bad IDs, missing or stale accounts and existing bindings before fetching', async () => {
    await resetState();
    globalThis.fetch = async () => { throw new Error('unexpected fetch'); };
    await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_NO_TOKEN });
    await storeSyntheticToken();
    let requests = 0;
    globalThis.fetch = async () => { requests++; return response(200, gist); };
    for (const candidate of ['', '   ', '../user', 'abc/def', 'abc?x=1']) {
      await assert.rejects(gistTagStore.bind(candidate, 'octocat'), { message: GIST_ID_INVALID });
    }
    await assert.rejects(gistTagStore.bind(id, 'other-account'), { message: GIST_BIND_FAILED });
    await authStore.update({ gistId: 'already-bound' });
    await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_ALREADY_BOUND });
    assert.equal(requests, 0);
    assert.equal((await authStore.getConfig()).gistId, 'already-bound');
  });

  it('leaves the binding and cursor untouched for inaccessible or invalid sync files', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistSyncCursor: mtime });
    for (const status of [403, 404, 500]) {
      globalThis.fetch = async () => response(status);
      await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_BIND_FAILED });
    }
    globalThis.fetch = async () => { throw new Error('network failed'); };
    await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_BIND_FAILED });
    const withContent = (content: string, truncated = false) => ({ ...gist, files: { [file]: { content, truncated } } });
    for (const invalid of [
      { ...gist, id: 'abcdef' },
      { ...gist, owner: { login: 'other-account' } },
      { ...gist, public: true },
      { ...gist, truncated: true },
      { ...gist, files: {} },
      withContent(JSON.stringify(snapshot), true),
      withContent('{'),
      withContent(JSON.stringify({ ...snapshot, v: 3 })),
      withContent(JSON.stringify({ ...snapshot, tags: [] })),
      withContent(JSON.stringify({ ...snapshot, tags: { 'owner/repo': { tags: [] } } })),
      withContent(JSON.stringify({ ...snapshot, tagMeta: { topic: null } })),
    ]) {
      globalThis.fetch = async () => response(200, invalid);
      await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_BIND_INVALID });
    }
    const config = await authStore.getConfig();
    assert.equal(config.gistId, null);
    assert.equal(config.gistSyncCursor, mtime);
  });

  it('cannot replace another binding or commit after credentials change during validation', async () => {
    await resetState();
    await storeSyntheticToken();
    globalThis.fetch = async () => {
      await authStore.update({ gistId: 'other-binding', gistSyncCursor: mtime });
      return response(200, gist);
    };
    await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_ALREADY_BOUND });
    const config = await authStore.getConfig();
    assert.equal(config.gistId, 'other-binding');
    assert.equal(config.gistSyncCursor, mtime);
    await authStore.update({ gistId: null });
    globalThis.fetch = async () => {
      await authStore.clearToken();
      return response(200, gist);
    };
    await assert.rejects(gistTagStore.bind(id, 'octocat'), { message: GIST_BIND_FAILED });
    assert.equal((await authStore.getConfig()).gistId, null);
  });
});

describe('Gist recovery regressions', () => {
  it('reports the missing binding on Pull without contacting GitHub', async () => {
    await resetState();
    await storeSyntheticToken();
    let calls = 0;
    globalThis.fetch = async () => { calls++; return response(404); };
    await assert.rejects(idbTagStore.syncPull(), { message: GIST_NOT_BOUND });
    assert.equal(calls, 0);
  });

  it('push recreates a deleted remote gist even when local dirty set is empty', async () => {
    await resetState();
    await db.tags.put({
      full_name: 'owner/repo',
      manualTags: ['alpha'],
      autoTags: [],
      dismissedAutoTags: [],
      manualTagsMtime: '2026-06-24T12:00:00.000Z',
      autoTagsMtime: '2026-06-24T12:00:00.000Z',
      dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
      notes: 'hello',
      mtime: '2026-06-24T12:00:00.000Z',
    });
    const calls: string[] = [];
    let gistCreateCount = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);

      if (url.endsWith('/user') && method === 'GET') {
        return response(200, { login: 'octocat', avatar_url: null, name: 'OctoCat' });
      }
      if (url.includes('/user/starred?per_page=1&page=1') && method === 'GET') {
        return response(200, []);
      }
      if (url.endsWith('/gists') && method === 'POST') {
        gistCreateCount++;
        return response(201, { id: gistCreateCount === 1 ? 'probe-gist' : 'fresh-gist' });
      }
      if (url.endsWith('/gists/probe-gist') && method === 'DELETE') {
        return response(204);
      }
      if (url.endsWith('/gists/dead-gist') && method === 'GET') {
        return response(404);
      }
      if (url.endsWith('/gists/fresh-gist') && method === 'PATCH') {
        const raw = init?.body;
        const parsed = JSON.parse(String(raw)) as {
          files: Record<string, { content: string }>;
        };
        const payload = JSON.parse(
          parsed.files['better-github-stars-manager-tags.json'].content,
        ) as GistPayload;
        assert.equal(payload.v, 2);
        assert.deepEqual(payload.tags['owner/repo'], {
          manualTags: ['alpha'],
          autoTags: [],
          dismissedAutoTags: [],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:00:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'hello',
          favorite: false,
          gh_list_id: null,
          mtime: '2026-06-24T12:00:00.000Z',
        });
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await authStore.setToken('github_pat_test');
    await authStore.update({ gistId: 'dead-gist' });

    const result = await gistTagStore.push(snapshotDirtyForPush());
    assert.equal(result.pushed, 0);
    assert.equal(result.recreated, true);
    assert.equal(result.snapshot, 1);

    const cfg = await authStore.getConfig();
    assert.equal(cfg.gistId, 'fresh-gist');
    assert.match(String(cfg.gistSyncCursor), /^20/);
    assert.deepEqual(calls.slice(-3), [
      'GET https://api.github.com/gists/dead-gist',
      'POST https://api.github.com/gists',
      'PATCH https://api.github.com/gists/fresh-gist',
    ]);
  });

  it('pull clears a dead bound gist id after remote 404', async () => {
    await resetState();
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);

      if (url.endsWith('/user') && method === 'GET') {
        return response(200, { login: 'octocat', avatar_url: null, name: 'OctoCat' });
      }
      if (url.includes('/user/starred?per_page=1&page=1') && method === 'GET') {
        return response(200, []);
      }
      if (url.endsWith('/gists') && method === 'POST') {
        return response(201, { id: 'probe-gist' });
      }
      if (url.endsWith('/gists/probe-gist') && method === 'DELETE') {
        return response(204);
      }
      if (url.endsWith('/gists/dead-gist') && method === 'GET') {
        return response(404);
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await authStore.setToken('github_pat_test');
    await authStore.update({ gistId: 'dead-gist' });

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 0, total: 0, missing: true });

    const cfg = await authStore.getConfig();
    assert.equal(cfg.gistId, null);
    const account = await authStore.getAccount();
    assert.equal(account.gistId, null);
    assert.deepEqual(calls.at(-1), 'GET https://api.github.com/gists/dead-gist');
  });

  it('push creates a new gist when none is currently bound, even without dirty changes', async () => {
    await resetState();
    await db.tags.put({
      full_name: 'owner/repo',
      manualTags: ['alpha'],
      autoTags: [],
      dismissedAutoTags: [],
      manualTagsMtime: '2026-06-24T12:00:00.000Z',
      autoTagsMtime: '2026-06-24T12:00:00.000Z',
      dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
      notes: 'hello',
      mtime: '2026-06-24T12:00:00.000Z',
    });
    const calls: string[] = [];
    let gistCreateCount = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);

      if (url.endsWith('/user') && method === 'GET') {
        return response(200, { login: 'octocat', avatar_url: null, name: 'OctoCat' });
      }
      if (url.includes('/user/starred?per_page=1&page=1') && method === 'GET') {
        return response(200, []);
      }
      if (url.endsWith('/gists') && method === 'POST') {
        gistCreateCount++;
        return response(201, { id: gistCreateCount === 1 ? 'probe-gist' : 'fresh-gist' });
      }
      if (url.endsWith('/gists/probe-gist') && method === 'DELETE') {
        return response(204);
      }
      if (url.endsWith('/gists/fresh-gist') && method === 'PATCH') {
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await authStore.setToken('github_pat_test');

    const result = await gistTagStore.push(snapshotDirtyForPush());
    assert.equal(result.pushed, 0);
    assert.equal(result.recreated, true);
    assert.equal(result.snapshot, 1);

    const cfg = await authStore.getConfig();
    assert.equal(cfg.gistId, 'fresh-gist');
    assert.deepEqual(calls.slice(-2), [
      'POST https://api.github.com/gists',
      'PATCH https://api.github.com/gists/fresh-gist',
    ]);
  });

  it('push failure keeps dirty repo and tag meta queued', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await idbTagStore.setTags('owner/repo', ['alpha']);
    await idbTagStore.upsertMeta({ name: 'alpha', color: '#ff0000', dimension: null, excluded: false, mtime: '2026-06-24T12:00:00.000Z' });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') return response(500, {});
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await assert.rejects(
      () => idbTagStore.syncPush(),
      (e: unknown) => e instanceof Error && e.message === GIST_PUSH_FAILED,
    );
    assert.deepEqual(snapshotDirty(), { names: ['owner/repo'], meta: true });
  });

  it('push recovers tag dirtiness from IndexedDB after in-memory state is lost', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await idbTagStore.setTags('owner/repo', ['alpha']);
    assert.equal(await db.tagDirtyOutbox.count(), 1);
    resetDirtyForDev();
    assert.deepEqual(snapshotDirty(), { names: [], meta: false });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') return response(200, {});
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const result = await idbTagStore.syncPush();
    assert.equal(result.pushed, 1);
    assert.equal(await db.tagDirtyOutbox.count(), 0);
  });

  it('push only clears the dirty versions included in the uploaded snapshot', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await idbTagStore.setTags('owner/repo', ['alpha']);
    const patched = { payload: null as GistPayload | null };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') {
        patched.payload = parsePatchedPayload(init);
        await idbTagStore.setNotes('owner/repo', 'changed while patch was in flight');
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const result = await idbTagStore.syncPush();
    assert.equal(result.pushed, 1);
    assert.equal(patched.payload?.tags['owner/repo']?.notes, '');
    assert.deepEqual(snapshotDirty(), { names: ['owner/repo'], meta: false });
    assert.equal(await db.tagDirtyOutbox.count(), 1);
  });

  it('push only clears tag meta when the uploaded meta version is still current', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await idbTagStore.upsertMeta({ name: 'alpha', color: '#ff0000', dimension: null, excluded: false, mtime: '2026-06-24T12:00:00.000Z' });
    const patched = { payload: null as GistPayload | null };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') {
        patched.payload = parsePatchedPayload(init);
        await idbTagStore.upsertMeta({ name: 'alpha', color: '#00ff00', dimension: null, excluded: false, mtime: '2026-06-24T12:01:00.000Z' });
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const result = await idbTagStore.syncPush();
    assert.equal(result.pushed, 1);
    assert.equal(patched.payload?.tagMeta.alpha.color, '#ff0000');
    assert.deepEqual(snapshotDirty(), { names: [], meta: true });
  });

  it('derives dirty meta state from the pushed snapshot instead of caller flags', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await idbTagStore.upsertMeta({ name: 'alpha', color: '#ff0000', dimension: null, excluded: false, mtime: '2026-06-24T12:00:00.000Z' });
    const dirtySnapshot = snapshotDirtyForPush();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') {
        const payload = parsePatchedPayload(init);
        assert.equal(payload.tagMeta.alpha.color, '#ff0000');
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const result = await gistTagStore.push(dirtySnapshot);
    assert.equal(result.pushed, 1);
    assert.deepEqual(snapshotDirty(), { names: [], meta: false });
  });

  it('push exports only the newest metadata spelling for each canonical tag', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await db.tagMeta.bulkPut([
      {
        name: 'UI',
        color: '#ff0000',
        dimension: null,
        excluded: false,
        mtime: '2026-06-24T12:00:00.000Z',
      },
      {
        name: 'ＵＩ',
        color: '#000000',
        dimension: null,
        excluded: true,
        mtime: '2026-06-24T12:10:00.000Z',
      },
    ]);
    const patched = { payload: null as GistPayload | null };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gists/bound-gist') && method === 'GET') return boundGist();
      if (url.endsWith('/gists/bound-gist') && method === 'PATCH') {
        patched.payload = parsePatchedPayload(init);
        return response(200, {});
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const result = await gistTagStore.push({ names: [], meta: true, metaVersion: 0 });

    assert.equal(result.snapshot, 2);
    assert.deepEqual(Object.keys(patched.payload?.tagMeta ?? {}), ['ＵＩ']);
    assert.equal(patched.payload?.tagMeta['ＵＩ']?.excluded, true);
    assert.equal(patched.payload?.tagMeta['ＵＩ']?.color, '#000000');
  });

  it('pull imports v1 tags as manual tags', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload: GistPayload = {
      v: 1,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {
        'owner/v1': {
          tags: ['legacy'],
          notes: 'v1',
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    assert.deepEqual((await db.tags.get('owner/v1'))?.manualTags, ['legacy']);
    assert.deepEqual((await db.tags.get('owner/v1'))?.autoTags, []);
    assert.deepEqual((await db.tags.get('owner/v1'))?.dismissedAutoTags, []);
  });

  it('pull imports metadata for a canonical tag that does not exist locally', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload: GistPayload = {
      v: 2,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {},
      tagMeta: {
        'ＵＩ': {
          color: '#123456',
          dimension: 'kind',
          excluded: true,
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
    };
    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();

    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    assert.deepEqual(await db.tagMeta.toArray(), [{
      name: 'ＵＩ',
      color: '#123456',
      dimension: 'kind',
      excluded: true,
      mtime: '2026-06-24T12:00:00.000Z',
    }]);
  });

  it('pull imports v2 explicit layers as source of truth', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload: GistPayload = {
      v: 2,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {
        'owner/v2': {
          manualTags: [],
          autoTags: ['auto'],
          dismissedAutoTags: ['dismissed'],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:00:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'v2',
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    assert.deepEqual((await db.tags.get('owner/v2'))?.manualTags, []);
    assert.deepEqual((await db.tags.get('owner/v2'))?.autoTags, ['auto']);
    assert.deepEqual((await db.tags.get('owner/v2'))?.dismissedAutoTags, ['dismissed']);
  });

  it('pull ignores v2 rows that only contain the released v1 tags shape', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload = {
      v: 2,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {
        'owner/partial': {
          tags: ['legacy-fallback-should-not-import'],
          notes: 'partial',
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 0, total: 1, missing: false });
    assert.equal(await db.tags.get('owner/partial'), undefined);
  });

  it('pull ignores v2 rows missing layer mtimes', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload = {
      v: 2,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {
        'owner/no-layer-mtime': {
          manualTags: ['manual'],
          autoTags: ['auto'],
          dismissedAutoTags: [],
          notes: 'missing layer mtimes',
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 0, total: 1, missing: false });
    assert.equal(await db.tags.get('owner/no-layer-mtime'), undefined);
  });

  it('pull ignores v2 rows with invalid favorite or list id fields', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    const payload = {
      v: 2,
      exportedAt: '2026-06-24T12:00:00.000Z',
      tags: {
        'owner/bad-favorite': {
          manualTags: ['manual'],
          autoTags: [],
          dismissedAutoTags: [],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:00:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'bad favorite',
          favorite: 'yes',
          mtime: '2026-06-24T12:00:00.000Z',
        },
        'owner/bad-list': {
          manualTags: ['manual'],
          autoTags: [],
          dismissedAutoTags: [],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:00:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'bad list id',
          gh_list_id: '123',
          mtime: '2026-06-24T12:00:00.000Z',
        },
        'owner/good': {
          manualTags: ['manual'],
          autoTags: [],
          dismissedAutoTags: [],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:00:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'good',
          favorite: true,
          gh_list_id: null,
          mtime: '2026-06-24T12:00:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 1, total: 3, missing: false });
    assert.equal(await db.tags.get('owner/bad-favorite'), undefined);
    assert.equal(await db.tags.get('owner/bad-list'), undefined);
    assert.equal((await db.tags.get('owner/good'))?.favorite, true);
  });

  it('pull merges tag layers independently so remote auto changes do not overwrite newer local manual tags', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await db.tags.put({
      full_name: 'owner/layered',
      manualTags: ['local-manual'],
      autoTags: ['old-auto'],
      dismissedAutoTags: [],
      manualTagsMtime: '2026-06-24T12:10:00.000Z',
      autoTagsMtime: '2026-06-24T12:00:00.000Z',
      dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
      notes: 'same-note',
      favorite: false,
      mtime: '2026-06-24T12:10:00.000Z',
    });
    const payload: GistPayload = {
      v: 2,
      exportedAt: '2026-06-24T12:20:00.000Z',
      tags: {
        'owner/layered': {
          manualTags: ['stale-manual'],
          autoTags: ['new-auto'],
          dismissedAutoTags: [],
          manualTagsMtime: '2026-06-24T12:00:00.000Z',
          autoTagsMtime: '2026-06-24T12:20:00.000Z',
          dismissedAutoTagsMtime: '2026-06-24T12:00:00.000Z',
          notes: 'same-note',
          favorite: false,
          mtime: '2026-06-24T12:20:00.000Z',
        },
      },
      tagMeta: {},
    };

    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();
    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    const layered = await db.tags.get('owner/layered');
    assert.deepEqual(layered?.manualTags, ['local-manual']);
    assert.deepEqual(layered?.autoTags, ['new-auto']);
    assert.deepEqual(layered?.manualTagsMtime, '2026-06-24T12:10:00.000Z');
    assert.deepEqual(layered?.autoTagsMtime, '2026-06-24T12:20:00.000Z');
  });

  it('pull keeps a newer local delete tombstone and collapses canonical metadata aliases', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await db.tagMeta.bulkPut([
      {
        name: 'UI',
        color: '#000000',
        dimension: 'kind',
        excluded: true,
        mtime: '2026-06-24T12:20:00.000Z',
      },
      {
        name: 'ui',
        color: '#ffffff',
        dimension: null,
        excluded: false,
        mtime: '2026-06-24T12:00:00.000Z',
      },
    ]);
    const payload: GistPayload = {
      v: 2,
      exportedAt: '2026-06-24T12:10:00.000Z',
      tags: {},
      tagMeta: {
        'ＵＩ': {
          color: '#123456',
          dimension: null,
          excluded: false,
          mtime: '2026-06-24T12:10:00.000Z',
        },
      },
    };
    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();

    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    assert.deepEqual(await db.tagMeta.toArray(), [{
      name: 'UI',
      color: '#000000',
      dimension: 'kind',
      excluded: true,
      mtime: '2026-06-24T12:20:00.000Z',
    }]);
  });

  it('resolves equal-mtime metadata conflicts in favor of deletion on every device', async () => {
    await resetState();
    await storeSyntheticToken();
    await authStore.update({ gistId: 'bound-gist' });
    await db.tagMeta.put({
      name: 'ui',
      color: '#ffffff',
      dimension: null,
      excluded: false,
      mtime: '2026-06-24T12:20:00.000Z',
    });
    const payload: GistPayload = {
      v: 2,
      exportedAt: '2026-06-24T12:20:00.000Z',
      tags: {},
      tagMeta: {
        UI: {
          color: '#000000',
          dimension: 'kind',
          excluded: true,
          mtime: '2026-06-24T12:20:00.000Z',
        },
      },
    };
    globalThis.fetch = gistGet(payload);

    const result = await gistTagStore.pull();

    assert.deepEqual(result, { merged: 1, total: 1, missing: false });
    assert.equal((await db.tagMeta.toArray())[0]?.name, 'UI');
    assert.equal((await db.tagMeta.toArray())[0]?.excluded, true);
  });

  it('converges equal-mtime Gist metadata regardless of which state is local', async () => {
    const mtime = '2026-06-24T12:20:00.000Z';
    const preferred = {
      name: 'ui',
      color: '#000000',
      dimension: 'topic',
      excluded: false,
      mtime,
    };
    const alternate = {
      name: 'ui',
      color: '#ffffff',
      dimension: 'topic',
      excluded: false,
      mtime,
    };

    const pullAgainst = async (local: typeof preferred, remote: typeof preferred) => {
      await resetState();
      await storeSyntheticToken();
      await authStore.update({ gistId: 'bound-gist' });
      await db.tagMeta.put(local);
      const { name, ...remoteMeta } = remote;
      globalThis.fetch = gistGet({
        v: 2,
        exportedAt: mtime,
        tags: {},
        tagMeta: { [name]: remoteMeta },
      } satisfies GistPayload);

      await gistTagStore.pull();
      return db.tagMeta.get('ui');
    };

    assert.deepEqual(await pullAgainst(alternate, preferred), preferred);
    assert.deepEqual(await pullAgainst(preferred, alternate), preferred);
  });
});
