// SoundCloud's public API is roughly ten times faster than asking yt-dlp, and
// it reports up front whether a track is a 30 second preview or DRM blocked,
// so the slow yt-dlp path is only used when this fails.
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const CLIENT_TTL = 60 * 60_000;
let clientId = '';
let clientAt = 0;

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
  if (!res.ok) throw new Error(`SoundCloud ${res.status}`);
  return res.text();
}

async function findClientId() {
  const html = await fetchText('https://soundcloud.com/');
  const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/[^"]+\.js)"/g)]
    .map((match) => match[1])
    .slice(-14)
    .reverse();
  const bodies = await Promise.all(
    scripts.map((src) => fetchText(src).catch(() => '')),
  );
  for (const body of bodies) {
    const match = /client_id:"([A-Za-z0-9]{20,40})"/.exec(body) || /client_id=([A-Za-z0-9]{20,40})/.exec(body);
    if (match) return match[1];
  }
  throw new Error('SoundCloud client id not found');
}

async function client(force = false) {
  if (!force && clientId && Date.now() - clientAt < CLIENT_TTL) return clientId;
  clientId = await findClientId();
  clientAt = Date.now();
  return clientId;
}

async function api(path, attempt = 0) {
  const id = await client(attempt > 0);
  const joiner = path.includes('?') ? '&' : '?';
  const res = await fetch(`https://api-v2.soundcloud.com${path}${joiner}client_id=${id}`, {
    headers: { 'User-Agent': UA },
  });
  if ((res.status === 401 || res.status === 403) && attempt < 1) return api(path, attempt + 1);
  if (!res.ok) throw new Error(`SoundCloud API ${res.status}`);
  return res.json();
}

function playable(item) {
  return Boolean(item && item.id && item.policy === 'ALLOW' && item.streamable !== false);
}

function toTrack(item) {
  const artwork = item.artwork_url || item.user?.avatar_url || null;
  return {
    id: item.id,
    title: String(item.title || 'Unknown title'),
    artist: String(item.user?.username || 'SoundCloud'),
    duration: Number(item.duration) || 0,
    artwork: artwork ? artwork.replace('-large', '-t500x500') : null,
    permalink: String(item.permalink_url || ''),
    playable: playable(item),
  };
}

export async function search(query, limit = 8) {
  const data = await api(`/search/tracks?q=${encodeURIComponent(query)}&limit=${Math.max(limit * 2, 10)}`);
  const items = Array.isArray(data.collection) ? data.collection : [];
  const tracks = items.map(toTrack);
  const playableTracks = tracks.filter((track) => track.playable);
  return (playableTracks.length >= 3 ? playableTracks : tracks).slice(0, limit);
}

async function streamUrlFor(id) {
  const info = await api(`/tracks/${id}`);
  if (!playable(info)) return null;
  const transcodings = Array.isArray(info.media?.transcodings) ? info.media.transcodings : [];
  const ordered = [
    ...transcodings.filter((item) => item.format?.protocol === 'progressive'),
    ...transcodings.filter((item) => item.preset === 'aac_160k'),
    ...transcodings,
  ];
  for (const transcoding of ordered) {
    if (!transcoding?.url) continue;
    try {
      const url = await client();
      const res = await fetch(`${transcoding.url}?client_id=${url}`, { headers: { 'User-Agent': UA } });
      if (!res.ok) continue;
      const body = await res.json();
      if (body?.url) return String(body.url);
    } catch {
      /* try the next transcoding */
    }
  }
  return null;
}

// Resolve a playable stream for whatever the app knows about the track.
export async function resolveStream(track) {
  const identifier = String(track.identifier || '');
  if (track.source === 'soundcloud' && /^\d{5,}$/.test(identifier)) {
    const direct = await streamUrlFor(identifier).catch(() => null);
    if (direct) return direct;
  }

  const queries = [
    [track.artist, track.title].filter(Boolean).join(' ').trim(),
    String(track.title || '').trim(),
  ].filter(Boolean);
  const wanted = Number(track.duration) > 10_000 ? Number(track.duration) / 1000 : Number(track.duration) || 0;

  const seen = new Set();
  for (const query of [...new Set(queries)]) {
    const results = await search(query, 8).catch(() => []);
    const candidates = results.filter((item) => item.playable && !seen.has(item.id));
    for (const item of candidates) seen.add(item.id);
    candidates.sort((a, b) => {
      if (!wanted) return 0;
      return Math.abs(a.duration / 1000 - wanted) - Math.abs(b.duration / 1000 - wanted);
    });
    for (const candidate of candidates.slice(0, 3)) {
      const url = await streamUrlFor(candidate.id).catch(() => null);
      if (url) return url;
    }
  }
  return null;
}
