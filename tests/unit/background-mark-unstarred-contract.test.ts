import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import type { Star, SyncProgress, Tag, TagMeta } from '../../src/types';
import { authStore } from '../../src/auth/auth-store';
import { githubStarSource } from '../../src/api/github-star-source';
import { db } from '../../src/storage/db';
import '../../src/background/index';
import { installGitHubCredential } from '../helpers/github-credential';
import * as backgroundQueries from '../../src/background/query';
import type { BackgroundRequest, BackgroundResponse } from '../../src/runtime/background-command';


type BackgroundListener = (
  req: unknown,
  sender: unknown,
  sendResponse: (response: BackgroundResponse) => void,
) => boolean;

const chromeHarness = vi.hoisted(() => {
  type StorageListener = (
    changes: Record<string, { oldValue: unknown; newValue: unknown }>,
    areaName: string,
  ) => void;

  const storageState: Record<string, unknown> = {
    gsm_config: { langTagMigrationDone: true },
  };
  const storageListeners = new Set<StorageListener>();
  const sessionState: Record<string, unknown> = {};
  const messages: unknown[] = [];
  const messageListeners: BackgroundListener[] = [];
  let sendObserver: ((message: unknown) => void) | null = null;

  const api = {
    storage: {
      local: {
        async get(key: string | string[]) {
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map((item) => [item, storageState[item]]));
        },
        async set(next: Record<string, unknown>) {
          const changes: Record<string, { oldValue: unknown; newValue: unknown }> = {};
          for (const [key, value] of Object.entries(next)) {
            changes[key] = { oldValue: storageState[key], newValue: value };
            storageState[key] = value;
          }
          for (const listener of storageListeners) listener(changes, 'local');
        },
        async remove(key: string | string[]) {
          const keys = Array.isArray(key) ? key : [key];
          const changes: Record<string, { oldValue: unknown; newValue: unknown }> = {};
          for (const item of keys) {
            if (!Object.prototype.hasOwnProperty.call(storageState, item)) continue;
            changes[item] = { oldValue: storageState[item], newValue: undefined };
            delete storageState[item];
          }
          for (const listener of storageListeners) listener(changes, 'local');
        },
        async clear() {
          const changes: Record<string, { oldValue: unknown; newValue: unknown }> = {};
          for (const key of Object.keys(storageState)) {
            changes[key] = { oldValue: storageState[key], newValue: undefined };
            delete storageState[key];
          }
          for (const listener of storageListeners) listener(changes, 'local');
        },
      },
      session: {
        async get(key: string) {
          return key in sessionState ? { [key]: sessionState[key] } : {};
        },
        async set(next: Record<string, unknown>) {
          Object.assign(sessionState, next);
        },
        async remove(key: string) {
          delete sessionState[key];
        },
      },
      onChanged: {
        addListener(listener: StorageListener) {
          storageListeners.add(listener);
        },
        removeListener(listener: StorageListener) {
          storageListeners.delete(listener);
        },
      },
    },
    alarms: {
      async get() { return undefined; },
      async create() {},
      async clear() { return false; },
      onAlarm: { addListener() {} },
    },
    runtime: {
      id: 'synthetic-extension',
      getURL: (path: string) => `chrome-extension://synthetic-extension/${path}`,
      async sendMessage(message: unknown) {
        messages.push(message);
        sendObserver?.(message);
      },
      onMessage: {
        addListener(listener: BackgroundListener) {
          messageListeners.push(listener);
        },
      },
      onConnect: {
        addListener() {},
      },
      onInstalled: {
        addListener() {},
      },
      onStartup: { addListener() {} },
    },
  };

  Object.defineProperty(globalThis, 'chrome', { value: api, configurable: true });

  return {
    api,
    messages,
    messageListeners,
    reset() {
      messages.length = 0;
      sendObserver = null;
    },
    setSendObserver(observer: ((message: unknown) => void) | null) {
      sendObserver = observer;
    },
  };
});

function starRow(fullName = 'octo/repo'): Star {
  return {
    full_name: fullName,
    html_url: `https://github.com/${fullName}`,
    description: 'A repository',
    language: 'TypeScript',
    stargazers_count: 42,
    topics: ['testing'],
    pushed_at: '2030-01-02T03:04:05.000Z',
    created_at: '2020-01-02T03:04:05.000Z',
    fork: false,
    archived: false,
    starred_at: '2030-01-01T00:00:00.000Z',
    tombstone: false,
    synced_at: '2030-01-02T03:04:05.000Z',
  };
}

function tagRow(fullName = 'octo/repo'): Tag {
  return {
    full_name: fullName,
    manualTags: ['keeper'],
    autoTags: ['topic'],
    dismissedAutoTags: ['dismissed'],
    manualTagsMtime: '2030-01-01T00:00:00.000Z',
    autoTagsMtime: '2030-01-01T00:00:00.000Z',
    dismissedAutoTagsMtime: '2030-01-01T00:00:00.000Z',
    notes: 'preserve me',
    favorite: true,
    mtime: '2030-01-01T00:00:00.000Z',
  };
}

function tagMetaRow(): TagMeta {
  return {
    name: 'keeper',
    dimension: 'framework',
    color: '#123456',
    mtime: '2030-01-01T00:00:00.000Z',
    excluded: false,
  };
}

async function sendBackground(req: BackgroundRequest, sender: chrome.runtime.MessageSender = {}): Promise<BackgroundResponse> {
  const listener = chromeHarness.messageListeners.at(-1);
  assert.ok(listener, 'background onMessage listener should be registered');

  const responses: BackgroundResponse[] = [];
  const keepAlive = listener(req, sender, (response) => responses.push(response));
  assert.equal(keepAlive, true);

  await vi.waitFor(() => assert.equal(responses.length, 1));
  return responses[0];
}

describe('background library mutation contract', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    chromeHarness.reset();
    await db.delete();
    await db.open();
    await chrome.storage.local.clear();
    await chrome.storage.local.set({ gsm_config: { langTagMigrationDone: true } });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    chromeHarness.reset();
    await db.delete();
  });

  it('accepts Gist binding only from the extension Options page', async () => {
    await installGitHubCredential();
    const gistId = '0123456789abcdef0123456789abcdef';
    const req = { type: 'gistBind', accountLogin: 'octocat', gistId } as const;
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('src/options/index.html') };
    const snapshot = { v: 2, tags: {}, tagMeta: {}, exportedAt: '2030-01-01T00:00:00.000Z' };
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      id: gistId, public: false, owner: { login: 'octocat' },
      files: { 'better-github-stars-manager-tags.json': { content: JSON.stringify(snapshot) } },
    }));
    for (const invalid of [
      { ...sender, id: 'different-extension' },
      { ...sender, url: 'https://github.com/octocat' },
      { ...sender, url: chrome.runtime.getURL('src/popup/index.html') },
    ]) {
      assert.equal((await sendBackground(req, invalid)).ok, false);
    }
    assert.equal(request.mock.calls.length, 0);
    const unbound = await sendBackground({ type: 'gistPull' });
    assert.equal(unbound.ok, false);
    assert.deepEqual(await sendBackground(req, sender), { ok: true, data: { gistId } });
    assert.equal(request.mock.calls.length, 1);
    assert.equal((await authStore.getConfig()).gistId, gistId);
    const status = await sendBackground({ type: 'getStatus' });
    assert.ok(status.ok && status.data && typeof status.data === 'object' && 'progress' in status.data);
    assert.equal(status.data.progress.phase, 'idle');
    assert.notEqual(status.data.progress.message, unbound.error);
  });

  it('bulk unstars confirmed rows and preserves annotations after a partial failure', async () => {
    await installGitHubCredential();
    await db.stars.bulkPut([starRow('octocat/one'), starRow('octocat/two'), starRow('octocat/three')]);
    await db.tags.put(tagRow('octocat/one'));
    const unstar = vi.spyOn(githubStarSource, 'unstar')
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('GH_RATE_LIMIT'));
    const response = await sendBackground({ type: 'bulkUnstar', accountLogin: 'octocat', fullNames: ['octocat/one', 'octocat/two', 'octocat/three'] });
    assert.deepEqual(response, { ok: true, data: {
      succeeded: ['octocat/one'], failed: [{ fullName: 'octocat/two', error: 'GH_RATE_LIMIT' }], notAttempted: ['octocat/three'],
    } });
    assert.equal(unstar.mock.calls.length, 2);
    assert.equal(unstar.mock.calls[0][1]?.credential?.accountLogin, 'octocat');
    assert.equal((await db.stars.get('octocat/one'))?.tombstone, true);
    assert.equal((await db.stars.get('octocat/one'))?.viewer_has_starred, false);
    assert.equal((await db.stars.get('octocat/two'))?.tombstone, false);
    assert.deepEqual(await db.tags.get('octocat/one'), tagRow('octocat/one'));
  });

  it('rejects a batch selected under a different account without touching GitHub', async () => {
    await installGitHubCredential();
    const unstar = vi.spyOn(githubStarSource, 'unstar');
    const response = await sendBackground({ type: 'bulkUnstar', accountLogin: 'another-account', fullNames: ['octocat/one'] });
    assert.equal(response.ok, false);
    assert.equal(unstar.mock.calls.length, 0);
  });

  it('clears tag assignments through the dispatcher and publishes committed annotations', async () => {
    await db.tags.bulkPut([tagRow('octo/first'), tagRow('octo/second')]);
    await db.tagMeta.put(tagMetaRow());
    const committedReads: Promise<Tag[]>[] = [];
    chromeHarness.setSendObserver((message) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'dataChanged') {
        committedReads.push(db.tags.toArray());
      }
    });

    assert.deepEqual(await sendBackground({ type: 'deleteAllTags' }), {
      ok: true,
      data: { assignmentsRemoved: 4, distinctTagsRemoved: 2 },
    });
    await vi.waitFor(() => assert.equal(committedReads.length, 1));
    const rows = await committedReads[0];
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.deepEqual(row.manualTags, []);
      assert.deepEqual(row.autoTags, []);
      assert.deepEqual(row.dismissedAutoTags, []);
      assert.equal(row.notes, 'preserve me');
      assert.equal(row.favorite, true);
    }
    assert.deepEqual(await db.tagMeta.get('keeper'), tagMetaRow());
    assert.equal(await db.tagDirtyOutbox.count(), 2);
  });

  it('deduplicates single-repository suggestions without reviving excluded tags', async () => {
    await db.tags.put({ ...tagRow(), manualTags: ['keeper', 'BLOCKED'] });
    const excluded: TagMeta = { ...tagMetaRow(), name: 'blocked', excluded: true };
    await db.tagMeta.put(excluded);
    const committedReads: Promise<Tag | undefined>[] = [];
    chromeHarness.setSendObserver((message) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'dataChanged') {
        committedReads.push(db.tags.get('octo/repo'));
      }
    });

    const response = await sendBackground({
      type: 'acceptSuggestions',
      full_name: 'octo/repo',
      toAdd: ['Keeper', 'fresh', 'FRESH', ' blocked '],
    });
    assert.deepEqual(response, { ok: true, data: { tags: ['keeper', 'fresh', 'topic'] } });
    await vi.waitFor(() => assert.equal(committedReads.length, 1));
    const row = await committedReads[0];
    assert.deepEqual(row?.manualTags, ['keeper', 'fresh']);
    assert.equal(row?.notes, 'preserve me');
    assert.equal(row?.favorite, true);
    assert.deepEqual(await db.tagMeta.get('blocked'), excluded);
  });

  it('counts only batch rows receiving new non-excluded suggestions', async () => {
    const unchanged = tagRow('octo/unchanged');
    const empty = tagRow('octo/empty');
    await db.tags.bulkPut([tagRow('octo/changed'), unchanged, empty]);
    const excluded: TagMeta = { ...tagMetaRow(), name: 'blocked', excluded: true };
    await db.tagMeta.put(excluded);
    chromeHarness.reset();

    assert.deepEqual(await sendBackground({
      type: 'acceptSuggestionsBatch',
      items: [
        { full_name: 'octo/changed', toAdd: ['fresh', 'FRESH', 'BLOCKED'] },
        { full_name: 'octo/unchanged', toAdd: ['KEEPER', 'blocked'] },
        { full_name: 'octo/empty', toAdd: [] },
      ],
    }), { ok: true, data: { count: 1 } });
    assert.deepEqual((await db.tags.get('octo/changed'))?.manualTags, ['keeper', 'fresh']);
    assert.deepEqual(await db.tags.get('octo/unchanged'), unchanged);
    assert.deepEqual(await db.tags.get('octo/empty'), empty);
    assert.deepEqual(await db.tagMeta.get('blocked'), excluded);
    assert.equal(await db.tagDirtyOutbox.count(), 1);
    assert.equal(chromeHarness.messages.filter((message) => (
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'dataChanged'
    )).length, 1);
  });

  it('keeps another Stars job active when an ordinary query fails', async () => {
    await installGitHubCredential();
    await authStore.update({ onboardingStage: 'done', seenOnboarding: true });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(githubStarSource, 'syncIncremental').mockImplementation(async () => {
      entered();
      await gate;
      return { added: 1 };
    });
    vi.spyOn(backgroundQueries, 'queryStars').mockRejectedValue(new Error('query unavailable'));
    const progress: SyncProgress[] = [];
    chromeHarness.setSendObserver((message) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'progress' && 'progress' in message) {
        progress.push(message.progress as SyncProgress);
      }
    });
    const sync = sendBackground({ type: 'syncIncremental' });
    await started;
    try {
      assert.equal(progress.at(-1)?.phase, 'incremental');
      const count = progress.length;
      const failed = await sendBackground({
        type: 'query',
        params: {
          filter: {
            query: '', languages: [], tags: [], tagMode: 'any', showTombstone: false,
            onlyFavorite: false, onlyUntagged: false, onlyArchived: false, onlyOwned: false,
            sortKey: 'starred_at', sortDir: 'desc',
          },
          offset: 0,
          limit: 25,
        },
      });
      assert.equal(failed.ok, false);
      if (!failed.ok) assert.match(failed.error, /query unavailable/);
      assert.equal(progress.length, count);
      assert.equal(progress.at(-1)?.phase, 'incremental');
    } finally {
      release();
    }
    assert.deepEqual(await sync, { ok: true, data: { added: 1, tagged: 0 } });
    assert.equal(progress.at(-1)?.phase, 'idle');
  });

  it('handles markUnstarred as a first-class background request for unknown repos', async () => {
    const unstar = vi.spyOn(githubStarSource, 'unstar').mockResolvedValue(undefined);

    const response = await sendBackground({ type: 'markUnstarred', full_name: 'missing/repo' });

    assert.deepEqual(response, { ok: false, error: 'Unknown repo: missing/repo' });
    assert.equal(unstar.mock.calls.length, 0);
  });

  it('remote-unstars before tombstoning, then broadcasts after the star row is persisted', async () => {
    const fullName = 'octo/repo';
    const events: string[] = [];
    await db.stars.put(starRow(fullName));
    await db.tags.put(tagRow(fullName));
    await db.tagMeta.put(tagMetaRow());

    chromeHarness.setSendObserver((message) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'dataChanged') {
        events.push('broadcast');
      }
    });

    vi.spyOn(githubStarSource, 'unstar').mockImplementation(async (requestedFullName) => {
      assert.equal(requestedFullName, fullName);
      events.push('remote-unstar');
    });

    const recordStarsPut = (_modifications: unknown, primKey: string) => {
      if (primKey === fullName) events.push('stars-put');
    };
    db.stars.hook('updating', recordStarsPut);

    let response: BackgroundResponse;
    try {
      response = await sendBackground({ type: 'markUnstarred', full_name: fullName });
    } finally {
      db.stars.hook('updating').unsubscribe(recordStarsPut);
    }

    assert.deepEqual(response, { ok: true, data: { full_name: fullName, tombstone: true } });

    assert.deepEqual(events, ['remote-unstar', 'stars-put', 'broadcast']);
    assert.equal((await db.stars.get(fullName))?.tombstone, true);
    assert.deepEqual(await db.tags.get(fullName), tagRow(fullName));
    assert.deepEqual(await db.tagMeta.get('keeper'), tagMetaRow());
  });

  it('does not tombstone or broadcast when the remote unstar fails', async () => {
    const fullName = 'octo/repo';
    const events: string[] = [];
    await db.stars.put(starRow(fullName));
    await db.tags.put(tagRow(fullName));
    await db.tagMeta.put(tagMetaRow());

    chromeHarness.setSendObserver((message) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'dataChanged') {
        events.push('broadcast');
      }
    });

    vi.spyOn(githubStarSource, 'unstar').mockImplementation(async () => {
      events.push('remote-unstar');
      throw new Error('REMOTE_UNSTAR_FAILED');
    });

    const recordStarsPut = (_modifications: unknown, primKey: string) => {
      if (primKey === fullName) events.push('stars-put');
    };
    db.stars.hook('updating', recordStarsPut);

    let response: BackgroundResponse;
    try {
      response = await sendBackground({ type: 'markUnstarred', full_name: fullName });
    } finally {
      db.stars.hook('updating').unsubscribe(recordStarsPut);
    }

    assert.equal(response.ok, false);
    assert.match(response.ok ? '' : response.error, /REMOTE_UNSTAR_FAILED/);
    assert.deepEqual(events, ['remote-unstar']);
    assert.equal((await db.stars.get(fullName))?.tombstone, false);
    assert.deepEqual(await db.tags.get(fullName), tagRow(fullName));
    assert.deepEqual(await db.tagMeta.get('keeper'), tagMetaRow());
  });

  it('queues markUnstarred behind an in-flight sync before applying the tombstone', async () => {
    const fullName = 'octo/repo';
    const events: string[] = [];
    let releaseSync!: () => void;
    const syncMayWrite = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });

    await db.stars.put(starRow(fullName));

    await installGitHubCredential();
    vi.spyOn(githubStarSource, 'syncIncremental').mockImplementation(async () => {
      events.push('sync-start');
      await syncMayWrite;
      await db.stars.put({ ...starRow(fullName), tombstone: false, synced_at: '2030-01-03T00:00:00.000Z' });
      events.push('sync-stale-put');
      return { added: 0 };
    });
    const unstar = vi.spyOn(githubStarSource, 'unstar').mockImplementation(async () => {
      events.push('remote-unstar');
    });

    const syncResponse = sendBackground({ type: 'syncIncremental' });
    await vi.waitFor(() => assert.deepEqual(events, ['sync-start']));

    const markResponse = sendBackground({ type: 'markUnstarred', full_name: fullName });
    await Promise.resolve();

    assert.equal(unstar.mock.calls.length, 0);
    assert.deepEqual(events, ['sync-start']);

    releaseSync();

    assert.equal((await syncResponse).ok, true);
    assert.deepEqual(await markResponse, { ok: true, data: { full_name: fullName, tombstone: true } });
    assert.deepEqual(events, ['sync-start', 'sync-stale-put', 'remote-unstar']);
    assert.equal((await db.stars.get(fullName))?.tombstone, true);
  });
});

describe('githubStarSource unstar contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects malformed full names before calling GitHub', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('unexpected network request');
    });

    for (const fullName of ['/repo', 'owner/', 'owner/repo/extra']) {
      await assert.rejects(
        () => githubStarSource.unstar(fullName),
        (error: unknown) => error instanceof Error && error.message === `Invalid repository name: ${fullName}`,
      );
    }

    assert.equal(fetchSpy.mock.calls.length, 0);
  });

  it('deletes the authenticated GitHub star resource for the selected repo', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    await installGitHubCredential('github_pat_synthetic');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(null, { status: 204 });
    });

    await githubStarSource.unstar('octo/repo name');

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.github.com/user/starred/octo/repo%20name');
    assert.equal(requests[0].init?.method, 'DELETE');

    const headers = new Headers(requests[0].init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer github_pat_synthetic');
    assert.equal(headers.get('accept'), 'application/vnd.github+json');
  });

  it('accepts delete 404 only after confirming the repo is accessible', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    await installGitHubCredential('github_pat_synthetic');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(null, { status: requests.length === 1 ? 404 : 200 });
    });

    await githubStarSource.unstar('octo/repo');

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'https://api.github.com/user/starred/octo/repo');
    assert.equal(requests[0].init?.method, 'DELETE');
    assert.equal(requests[1].url, 'https://api.github.com/repos/octo/repo');
    assert.equal(requests[1].init?.method, 'GET');
  });

  it('rejects delete 404 when the repo cannot be verified as accessible', async () => {
    await installGitHubCredential('github_pat_synthetic');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));

    await assert.rejects(
      () => githubStarSource.unstar('octo/repo'),
      (error: unknown) => error instanceof Error && error.message === 'GH_PAGE_STATUS:404',
    );
  });
});
