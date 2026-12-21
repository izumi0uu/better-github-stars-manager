import type { GistPayload, GistPayloadV1, GistPayloadV2, Tag, TagMeta } from '@/types';
import type { CountProgressCallback } from '@/api/tag-store';
import { db } from '@/storage/db';
import { authStore, type GitHubCredentialSnapshot } from '@/auth/auth-store';
import {
  clearDirty,
  clearTagDirtyOutbox,
  snapshotTagDirtyOutbox,
  type DirtySnapshot,
} from '@/storage/idb-tag-store';
import {
  GIST_ALREADY_BOUND,
  GIST_BIND_FAILED,
  GIST_BIND_INVALID,
  GIST_CREATE_FAILED,
  GIST_ID_INVALID,
  GIST_NO_TOKEN,
  GIST_NOT_BOUND,
  GIST_PULL_FAILED,
  GIST_PUSH_FAILED,
} from '@/api/errors';
import { normalizeStoredTag, type LegacyTagRow } from '@/storage/tag-shape';
import { canonicalTagKey, preferredCanonicalTagMeta } from '@/tags/tag-model';

/**
 * Gist as a zero-server cross-device sync channel, storing one tags+tagMeta
 * JSON snapshot. push writes the full snapshot; pull merges tag assignment
 * layers independently so auto-tag reconciliation cannot overwrite newer
 * manual tags from another device.
 *
 * Pull can import the released v1 `tags[]` payload shape. Mixed-version writes
 * from unpublished/development builds are not a supported compatibility mode.
 */

const GIST_FILENAME = 'better-github-stars-manager-tags.json';
const GIST_DESC = 'Better GitHub Stars Manager — tag sync (do not edit)';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSyncGist(body: unknown, id: string, accountLogin: string): boolean {
  if (!isRecord(body) || body.id !== id || body.public !== false || body.truncated || !isRecord(body.files)) return false;
  if (!isRecord(body.owner) || typeof body.owner.login !== 'string' ||
      body.owner.login.toLowerCase() !== accountLogin) return false;
  const file = body.files[GIST_FILENAME];
  if (!isRecord(file) || file.truncated || typeof file.content !== 'string') return false;
  let payload: unknown;
  try {
    payload = JSON.parse(file.content);
  } catch {
    return false;
  }
  if (!isRecord(payload) || typeof payload.exportedAt !== 'string' ||
      !isRecord(payload.tags) || !isRecord(payload.tagMeta)) return false;
  const version = payload.v;
  if (version !== 1 && version !== 2) return false;
  return Object.entries(payload.tags).every(([name, row]) =>
    /^[^/\s]+\/[^/\s]+$/.test(name) && isGistTagRow(row, version)) &&
    Object.entries(payload.tagMeta).every(([name, meta]) =>
      name.trim() && isRecord(meta) && !('name' in meta) && typeof meta.mtime === 'string' &&
      (meta.color === null || typeof meta.color === 'string') &&
      (meta.dimension === null || typeof meta.dimension === 'string') &&
      (meta.excluded === undefined || typeof meta.excluded === 'boolean'));
}

async function gistHeaders(credential: GitHubCredentialSnapshot): Promise<HeadersInit> {
  if (!credential.mainToken) throw new Error(GIST_NO_TOKEN);
  await authStore.assertGitHubCredentialCurrent(credential);
  return {
    Authorization: `Bearer ${credential.mainToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
}

async function clearBoundGist(credential: GitHubCredentialSnapshot): Promise<void> {
  await authStore.updateForGitHubCredential(credential, { gistId: null, gistSyncCursor: null });
}

async function createGist(credential: GitHubCredentialSnapshot): Promise<string> {
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: await gistHeaders(credential),
    body: JSON.stringify({
      description: GIST_DESC,
      public: false,
      files: { [GIST_FILENAME]: { content: JSON.stringify({ v: 2, tags: {}, tagMeta: {}, exportedAt: new Date().toISOString() }) } },
    }),
  });
  if (!res.ok) throw new Error(GIST_CREATE_FAILED);
  const body = (await res.json()) as { id: string };
  await authStore.updateForGitHubCredential(credential, { gistId: body.id });
  return body.id;
}

async function ensureWritableGist(credential: GitHubCredentialSnapshot, gistId: string | null): Promise<{ id: string; recreated: boolean }> {
  if (gistId) {
    const res = await fetch(`https://api.github.com/gists/${gistId}`, {
      headers: await gistHeaders(credential),
    });
    await authStore.assertGitHubCredentialCurrent(credential);
    if (res.ok) return { id: gistId, recreated: false };
    if (res.status !== 404) throw new Error(GIST_PUSH_FAILED);
    await clearBoundGist(credential);
  }
  return { id: await createGist(credential), recreated: true };
}

async function readGist(credential: GitHubCredentialSnapshot, id: string): Promise<{ payload: GistPayload | null; missing: boolean }> {
  const res = await fetch(`https://api.github.com/gists/${id}`, { headers: await gistHeaders(credential) });
  await authStore.assertGitHubCredentialCurrent(credential);
  // 404 = the gist was deleted; 401/403 = token lost Gist access. Surface these
  // instead of silently returning null (which used to look like "0 merged" on Pull).
  if (res.status === 404) {
    await clearBoundGist(credential);
    return { payload: null, missing: true };
  }
  if (!res.ok) throw new Error(GIST_PULL_FAILED);
  const body = (await res.json()) as { files?: Record<string, { content?: string }> };
  const file = body.files?.[GIST_FILENAME];
  if (!file?.content) return { payload: null, missing: false };
  try {
    return { payload: JSON.parse(file.content) as GistPayload, missing: false };
  } catch {
    return { payload: null, missing: false };
  }
}

type PullResult = {
  merged: number;
  total: number;
  missing: boolean;
};

async function buildPayload(onProgress?: CountProgressCallback): Promise<{ payload: GistPayload; total: number }> {
  const total = (await db.tags.count()) + (await db.tagMeta.count());
  const tags: GistPayloadV2['tags'] = {};
  let done = 0;
  const tick = () => onProgress?.(done, total);
  tick();
  await db.tags.each((t) => {
    const normalized = normalizeStoredTag(t as LegacyTagRow);
    tags[normalized.full_name] = {
      manualTags: normalized.manualTags,
      autoTags: normalized.autoTags,
      dismissedAutoTags: normalized.dismissedAutoTags,
      manualTagsMtime: normalized.manualTagsMtime,
      autoTagsMtime: normalized.autoTagsMtime,
      dismissedAutoTagsMtime: normalized.dismissedAutoTagsMtime,
      notes: normalized.notes,
      favorite: normalized.favorite,
      gh_list_id: normalized.gh_list_id,
      mtime: normalized.mtime,
    };
    done++;
    if (done === total || done % 50 === 0) tick();
  });
  const tagMetaByKey = new Map<string, TagMeta>();
  await db.tagMeta.each((meta) => {
    const key = canonicalTagKey(meta.name);
    const current = tagMetaByKey.get(key);
    tagMetaByKey.set(key, current ? preferredCanonicalTagMeta(current, meta) : meta);
    done++;
    if (done === total || done % 50 === 0) tick();
  });
  const tagMeta: GistPayload['tagMeta'] = {};
  for (const meta of tagMetaByKey.values()) {
    const { name: _name, ...rest } = meta;
    tagMeta[meta.name] = rest;
  }
  tick();
  return { payload: { v: 2, tags, tagMeta, exportedAt: new Date().toISOString() }, total };
}

export const gistTagStore = {
  /** Validate the destination of future full-snapshot writes without importing or publishing any tags. */
  async bind(id: string, accountLogin: string): Promise<{ gistId: string }> {
    const gistId = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{1,64}$/.test(gistId)) throw new Error(GIST_ID_INVALID);
    const credential = await authStore.getGitHubCredentialSnapshot();
    if (!credential.mainToken) throw new Error(GIST_NO_TOKEN);
    if (!credential.accountLogin || typeof accountLogin !== 'string' ||
        accountLogin.trim().toLowerCase() !== credential.accountLogin) throw new Error(GIST_BIND_FAILED);
    if ((await authStore.getConfig()).gistId) throw new Error(GIST_ALREADY_BOUND);

    let body: unknown;
    try {
      const res = await fetch(`https://api.github.com/gists/${gistId}`, {
        headers: await gistHeaders(credential),
        cache: 'no-store',
        redirect: 'error',
      });
      if (!res.ok) throw new Error(GIST_BIND_FAILED);
      body = await res.json();
    } catch {
      throw new Error(GIST_BIND_FAILED);
    }
    if (!isSyncGist(body, gistId, credential.accountLogin)) throw new Error(GIST_BIND_INVALID);
    try {
      await authStore.bindGistIfUnbound(credential, gistId);
    } catch (error) {
      if (error instanceof Error && error.message === GIST_ALREADY_BOUND) throw error;
      throw new Error(GIST_BIND_FAILED);
    }
    return { gistId };
  },

  /**
   * Push: write the full local snapshot to the gist. Clears the dirty set after.
   * (Full-snapshot push is simpler than diffing and the payload is ~600KB < 1MB.)
   */
  async push(
    dirtySnapshot: DirtySnapshot,
    onProgress?: CountProgressCallback,
  ): Promise<{ pushed: number; snapshot: number; recreated: boolean }> {
    const credential = await authStore.getGitHubCredentialSnapshot();
    const { gistId } = await authStore.getConfig();
    const durableSnapshot = await snapshotTagDirtyOutbox();
    const pushedNames = new Set([
      ...dirtySnapshot.names.map(({ name }) => name),
      ...durableSnapshot.filter((row) => row.kind === 'tag').map((row) => row.key),
    ]);
    const pushingMeta = dirtySnapshot.meta
      || durableSnapshot.some((row) => row.kind === 'meta');
    const hasLocalChanges = pushedNames.size > 0 || pushingMeta;
    const pushed = pushedNames.size + (pushingMeta ? 1 : 0);
    const { id, recreated } = await ensureWritableGist(credential, gistId);
    // Explicit Push still creates/binds a gist when none exists, even if the
    // local snapshot hasn't changed since the last sync. Only skip work when
    // we're already bound to a live gist and there is nothing new to upload.
    if (!hasLocalChanges && !recreated) return { pushed: 0, snapshot: 0, recreated: false };

    const { payload, total } = await buildPayload(onProgress);
    const res = await fetch(`https://api.github.com/gists/${id}`, {
      method: 'PATCH',
      headers: await gistHeaders(credential),
      body: JSON.stringify({
        description: GIST_DESC,
        files: { [GIST_FILENAME]: { content: JSON.stringify(payload) } },
      }),
    });
    if (!res.ok) throw new Error(GIST_PUSH_FAILED);
    await authStore.withGitHubCredential(credential, async () => {
      await clearTagDirtyOutbox(durableSnapshot);
      clearDirty(dirtySnapshot);
    });
    await authStore.updateForGitHubCredential(credential, { gistSyncCursor: payload.exportedAt });
    onProgress?.(total, total);
    return { pushed, snapshot: total, recreated };
  },

  /**
   * Pull: read the gist and merge tag assignment layers independently. Notes,
   * favorite, and gh_list_id keep row-level mtime conflict resolution.
   */
  async pull(onProgress?: CountProgressCallback): Promise<PullResult> {
    const credential = await authStore.getGitHubCredentialSnapshot();
    const cfg = await authStore.getConfig();
    if (!cfg.gistId) throw new Error(GIST_NOT_BOUND);
    const { payload: remote, missing } = await readGist(credential, cfg.gistId);
    if (!remote) return { merged: 0, total: 0, missing };
    const total = Object.keys(remote.tags).length + Object.keys(remote.tagMeta).length;

    let merged = 0;
    let done = 0;
    const tick = () => onProgress?.(done, total);
    tick();

    // Merge each assignment layer independently. Released v1 payloads are
    // adapted at the import boundary; v2 rows must already be explicit layers.
    const remoteTagEntries = Object.entries(remote.tags);
    const localRows = await db.tags.bulkGet(remoteTagEntries.map(([full_name]) => full_name)) as (LegacyTagRow | undefined)[];
    const mergedTags: Tag[] = [];
    for (const [index, [full_name, remoteTag]] of remoteTagEntries.entries()) {
      const localRow = localRows[index];
      const local = localRow ? normalizeStoredTag(localRow) : undefined;
      const remoteNormalized = normalizeGistTag(full_name, remoteTag, remote.v);
      if (!remoteNormalized) {
        done++;
        if (done === total || done % 50 === 0) tick();
        continue;
      }
      if (!local) {
        mergedTags.push(remoteNormalized);
        merged++;
      } else {
        const next = mergeTagRowsByLayer(local, remoteNormalized);
        if (next.changed) {
          mergedTags.push(next.tag);
          merged++;
        }
      }
      done++;
      if (done === total || done % 50 === 0) tick();
    }
    if (mergedTags.length > 0) {
      await authStore.withGitHubCredential(credential, () => db.tags.bulkPut(mergedTags));
    }

    // Merge metadata aliases as one identity. This keeps an older spelling from
    // reappearing beside a newer delete tombstone after cross-device sync.
    const remoteMetaGroups = groupTagMeta(
      Object.entries(remote.tagMeta).map(([name, meta]) => ({ name, ...meta })),
    );
    const localMetaGroups = groupTagMeta(await db.tagMeta.toArray());
    await authStore.withGitHubCredential(credential, () => db.transaction('rw', db.tagMeta, async () => {
      for (const [key, remoteAliases] of remoteMetaGroups) {
        const localAliases = localMetaGroups.get(key) ?? [];
        const local = localAliases.length > 0 ? selectTagMeta(localAliases) : undefined;
        const remoteWinner = selectTagMeta(remoteAliases);
        const next = local
          ? preferredCanonicalTagMeta(local, remoteWinner)
          : remoteWinner;
        if (!isCanonicalMetaState(localAliases, next)) {
          if (localAliases.length > 0) {
            await db.tagMeta.bulkDelete(localAliases.map((meta) => meta.name));
          }
          await db.tagMeta.put(next);
          merged++;
        }
        done += remoteAliases.length;
        if (done === total || done % 50 === 0) tick();
      }
    }));

    tick();
    return { merged, total, missing: false };
  },
};

function isGistTagRow(row: unknown, version: GistPayload['v']): boolean {
  if (!isRecord(row) || typeof row.notes !== 'string' ||
      typeof row.mtime !== 'string' || (row.favorite !== undefined && typeof row.favorite !== 'boolean') ||
      (row.gh_list_id !== undefined && row.gh_list_id !== null && typeof row.gh_list_id !== 'number')) {
    return false;
  }
  if (version === 1) return !('full_name' in row) && isStringArray(row.tags);
  return isStringArray(row.manualTags) && isStringArray(row.autoTags) &&
    isStringArray(row.dismissedAutoTags) && typeof row.manualTagsMtime === 'string' &&
    typeof row.autoTagsMtime === 'string' && typeof row.dismissedAutoTagsMtime === 'string';
}

function normalizeGistTag(
  full_name: string,
  remoteTag: GistPayloadV1['tags'][string] | GistPayloadV2['tags'][string],
  version: GistPayload['v'],
): Tag | null {
  if (version === 1) return normalizeStoredTag({ full_name, ...remoteTag });
  if (!isGistTagRow(remoteTag, version)) return null;
  const row = remoteTag as GistPayloadV2['tags'][string];
  return normalizeStoredTag({
    full_name,
    manualTags: row.manualTags,
    autoTags: row.autoTags,
    dismissedAutoTags: row.dismissedAutoTags,
    manualTagsMtime: row.manualTagsMtime,
    autoTagsMtime: row.autoTagsMtime,
    dismissedAutoTagsMtime: row.dismissedAutoTagsMtime,
    notes: row.notes,
    favorite: row.favorite,
    gh_list_id: row.gh_list_id,
    mtime: row.mtime,
  });
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function mergeTagRowsByLayer(local: Tag, remote: Tag): { tag: Tag; changed: boolean } {
  let changed = false;
  const next: Tag = { ...local };

  if (remote.manualTagsMtime > local.manualTagsMtime) {
    next.manualTags = remote.manualTags;
    next.manualTagsMtime = remote.manualTagsMtime;
    changed = true;
  }
  if (remote.autoTagsMtime > local.autoTagsMtime) {
    next.autoTags = remote.autoTags;
    next.autoTagsMtime = remote.autoTagsMtime;
    changed = true;
  }
  if (remote.dismissedAutoTagsMtime > local.dismissedAutoTagsMtime) {
    next.dismissedAutoTags = remote.dismissedAutoTags;
    next.dismissedAutoTagsMtime = remote.dismissedAutoTagsMtime;
    changed = true;
  }
  if (remote.mtime > local.mtime) {
    next.notes = remote.notes;
    next.favorite = remote.favorite;
    next.gh_list_id = remote.gh_list_id;
    next.mtime = remote.mtime;
    changed = true;
  }

  const normalized = normalizeStoredTag(next);
  return { tag: normalized, changed };
}

function groupTagMeta(rows: readonly TagMeta[]): Map<string, TagMeta[]> {
  const groups = new Map<string, TagMeta[]>();
  for (const row of rows) {
    const key = canonicalTagKey(row.name);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function selectTagMeta(rows: readonly TagMeta[]): TagMeta {
  const first = rows[0];
  if (!first) throw new TypeError('Tag metadata group must not be empty.');
  return rows.slice(1).reduce(preferredCanonicalTagMeta, first);
}

function isCanonicalMetaState(rows: readonly TagMeta[], expected: TagMeta): boolean {
  if (rows.length !== 1) return false;
  const current = rows[0];
  return current?.name === expected.name
    && current.dimension === expected.dimension
    && current.color === expected.color
    && current.mtime === expected.mtime
    && current.excluded === expected.excluded;
}
