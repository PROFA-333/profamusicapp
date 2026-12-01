import { NODES, SOURCE_MAP, UNSUPPORTED_HINT, nodeBase } from './config.mjs';
import { makeToken } from './token.mjs';

const PROBE_TTL = 10 * 60_000;
const RETRY_DELAY = 60_000;

let active = null; // { node, info, at }
let probing = null;
let lastError = null;
let downUntil = 0;

async function probe(node) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${nodeBase(node)}/v4/info`, {
      headers: { Authorization: node.password, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Lavalink responded ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Walk the node list until one accepts our password, and remember it for a
// while so searches do not re-probe on every request.
async function selectNode({ force = false } = {}) {
  if (!force && active && Date.now() - active.at < PROBE_TTL) return active.node;
  if (!force && Date.now() < downUntil) {
    throw new Error(lastError ? `All Lavalink nodes failed (${lastError})` : 'Lavalink nodes unavailable');
  }
  if (probing) return probing;

  probing = (async () => {
    const failures = [];
    for (const node of NODES) {
      try {
        const info = await probe(node);
        const changed = !active || active.node.host !== node.host || active.node.port !== node.port;
        active = { node, info, at: Date.now() };
        lastError = null;
        downUntil = 0;
        if (changed) console.log(`[lavalink] using ${node.label} (${nodeBase(node)})`);
        return node;
      } catch (error) {
        failures.push(`${node.label}: ${error.message}`);
      }
    }
    active = null;
    downUntil = Date.now() + RETRY_DELAY;
    lastError = failures.join('; ') || 'no nodes configured';
    throw new Error(lastError);
  })().finally(() => {
    probing = null;
  });

  return probing;
}

/** Cheap check used by the search code paths: is a node known to work? */
export function nodeUsable() {
  return Boolean(active) && Date.now() >= downUntil;
}

export function nodeState() {
  return {
    ok: nodeUsable(),
    label: active?.node?.label || null,
    version: active?.info?.version?.semver || null,
    error: lastError,
  };
}

/** Forget the current node so the next call rotates to the next candidate. */
export function resetNode() {
  active = null;
  downUntil = 0;
}

async function request(path, { timeout = 20000, retry = true } = {}) {
  const node = await selectNode();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetch(`${nodeBase(node)}${path}`, {
      headers: { Authorization: node.password, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (error) {
    // Network hiccup or a dead node: move on to the next candidate once.
    if (!retry) throw error;
    lastError = `${node.label}: ${error.message}`;
    active = null;
    return request(path, { timeout, retry: false });
  } finally {
    clearTimeout(timer);
  }
  if ((res.status === 401 || res.status === 403) && retry) {
    // Wrong/rotated password on this node — try the next one.
    lastError = `${node.label}: Lavalink responded ${res.status}`;
    active = null;
    downUntil = 0;
    return request(path, { timeout, retry: false });
  }
  return res;
}

export async function nodeInfo() {
  const res = await request('/v4/info', { timeout: 9000 });
  if (!res.ok) throw new Error(`Lavalink responded ${res.status}`);
  const info = await res.json();
  return { ...info, label: active?.node?.label || 'lavalink' };
}

/** @returns {{tracks: any[], unavailable: boolean, reason: string|null}} */
export async function loadTracks(identifier) {
  const res = await request(`/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`);
  if (!res.ok) return { tracks: [], unavailable: true, reason: `Node responded ${res.status}` };
  const data = await res.json();
  if (data.loadType === 'error') {
    return { tracks: [], unavailable: true, reason: data.data?.message || data.exception?.message || null };
  }
  if (data.loadType === 'empty') return { tracks: [], unavailable: false, reason: null };
  const list = data.loadType === 'playlist' ? data.data?.tracks || [] : data.data || [];
  return { tracks: list, unavailable: false, reason: null };
}

export function normalizeTrack(raw, sourceId) {
  const info = raw?.info || {};
  const meta = SOURCE_MAP.get(sourceId);
  return {
    id: raw.encoded,
    stream: makeToken({
      t: info.title,
      a: info.author,
      s: sourceId,
      u: info.uri,
      i: info.identifier,
      d: Number(info.length) || 0,
    }),
    title: info.title || 'Unknown title',
    artist: info.author || 'Unknown artist',
    duration: Number(info.length) || 0,
    artwork: info.artworkUrl || null,
    source: sourceId,
    sourceName: meta?.name || info.sourceName || sourceId,
    uri: info.uri || null,
    encoded: raw.encoded || null,
    isStream: Boolean(info.isStream),
  };
}

export function unavailableMessage(sourceId) {
  const meta = SOURCE_MAP.get(sourceId);
  return `${meta?.name || sourceId} search is not available on this Lavalink node. ${UNSUPPORTED_HINT}`;
}

export async function resolveUrl(sourceId, url, limit = 20) {
  const result = await loadTracks(url);
  if (result.unavailable) return { tracks: [], unavailable: true, reason: result.reason };
  const tracks = result.tracks
    .map((raw) => normalizeTrack(raw, sourceId))
    .filter((track) => track.id && track.title)
    .slice(0, limit);
  return { tracks, unavailable: false, reason: null };
}

export async function searchLavalink(sourceId, query, limit = 12) {
  const meta = SOURCE_MAP.get(sourceId);
  if (!meta?.prefix) return { tracks: [], unavailable: true, reason: 'No search prefix' };
  const result = await loadTracks(`${meta.prefix}:${query}`);
  if (result.unavailable) {
    return { tracks: [], unavailable: true, reason: result.reason };
  }
  const tracks = result.tracks
    .map((raw) => normalizeTrack(raw, sourceId))
    .filter((track) => track.id && track.title)
    .slice(0, limit);
  return { tracks, unavailable: false, reason: null };
}

export async function fetchNodeLyrics(encoded) {
  if (!encoded) return null;
  try {
    const res = await request(`/v4/lyrics?track=${encodeURIComponent(encoded)}&skipTrackSource=false`, {
      timeout: 9000,
    });
    if (res.status !== 200) return null;
    const data = await res.json();
    const lines = Array.isArray(data.lines) ? data.lines : [];
    if (!lines.length && !data.text) return null;
    return {
      provider: data.provider || 'LavaLyrics',
      source: data.sourceName || 'lavalink',
      lines: lines.map((line) => ({
        time: Number(line.timestamp) || 0,
        duration: line.duration ?? null,
        text: String(line.line ?? ''),
      })),
      plain: data.text || '',
    };
  } catch {
    return null;
  }
}
