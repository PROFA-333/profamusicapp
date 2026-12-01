import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeToken } from './token.mjs';
import { ensureYtDlp } from './ytdlp.mjs';
import { resolveStream as soundCloudApiStream, search as soundCloudApiSearch } from './soundcloud.mjs';

// The bundled yt-dlp is a self-extracting binary; keep its temp files inside
// the project so it does not depend on the system temp drive having space.
const TEMP_DIR = path.resolve(process.cwd(), 'tmp', 'yt-dlp');
try {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
} catch {
  /* ignore */
}

const cache = new Map();
// Signed media URLs expire, so do not keep them around for hours.
const CACHE_TTL = 1000 * 60 * 90;
// YouTube rate-limits hosts that fan out many lookups at once, so keep the
// queue short and let requests wait their turn.
const MAX_CONCURRENT = 3;

// Optional Netscape cookies file. YouTube asks public hosts to "sign in to
// confirm you're not a bot"; with cookies yt-dlp can answer that itself.
// Cookie file precedence: explicit env var, then a cookies.txt dropped on the
// host's persistent disk (no environment change needed).
const COOKIE_FILE =
  process.env.YTDLP_COOKIES_FILE ||
  (process.env.DATA_DIR ? path.join(path.resolve(process.env.DATA_DIR), 'cookies.txt') : '');
// Hosts that cannot get past YouTube's bot check can skip the attempt entirely.
const YOUTUBE_DISABLED = /^(1|true|yes|on)$/i.test(process.env.YTDLP_DISABLE_YOUTUBE || '');

function cookieArgs() {
  if (!COOKIE_FILE) return [];
  try {
    if (fs.existsSync(COOKIE_FILE)) return ['--cookies', COOKIE_FILE];
  } catch {
    /* ignore */
  }
  return [];
}

let active = 0;
const waiting = [];

function acquire() {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  active -= 1;
  const next = waiting.shift();
  if (next) {
    active += 1;
    next();
  }
}

function spawnYtDlp(bin, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      windowsHide: true,
      env: { ...process.env, TMP: TEMP_DIR, TEMP: TEMP_DIR, TMPDIR: TEMP_DIR },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Audio lookup timed out'));
    }, timeout);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim().split('\n').pop() || 'Audio lookup failed'));
    });
  });
}

async function runYtDlp(args, timeout = 30000) {
  const bin = await ensureYtDlp();
  try {
    return await spawnYtDlp(bin, args, timeout);
  } catch (error) {
    // The binary was resolved but vanished (or was replaced); heal once.
    if (error.code !== 'ENOENT') throw error;
    return spawnYtDlp(await ensureYtDlp({ force: true }), args, timeout);
  }
}

function directTarget(track) {
  const source = track.source;
  const uri = track.uri || '';
  if (source === 'soundcloud' && uri) return uri;
  if ((source === 'youtube' || source === 'ytmusic') && /^[\w-]{11}$/.test(track.identifier || '')) {
    return `https://www.youtube.com/watch?v=${track.identifier}`;
  }
  if (/\.(m4a|mp3|ogg|opus|webm|aac|flac)(\?|$)/i.test(uri)) return uri;
  return null;
}

function searchTarget(track) {
  const query = [track.artist, track.title].filter(Boolean).join(' ').trim();
  return `ytsearch1:${query || 'music'}`;
}

// Titles arrive from search results with promo noise attached ("(Official
// Video)", "[4K]", "feat. …"), which makes SoundCloud matches much worse.
function cleanText(value) {
  return String(value || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\s+(?:feat|ft|featuring)\.?\s+.*$/i, ' ')
    .replace(/\s*[-–—|]\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyric[s]?\s+video|visuali[sz]er)\b.*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function soundCloudQueries(track) {
  const title = cleanText(track.title);
  const artist = cleanText(track.artist);
  // The title usually contains the artist already, and adding a channel name
  // ("7clouds", "Vevo") can return nothing; try the plain title first.
  const queries = [
    title,
    [artist, title].filter(Boolean).join(' ').trim(),
    [track.artist, track.title].filter(Boolean).join(' ').trim(),
  ].filter(Boolean);
  return [...new Set(queries)];
}

function clientArgs(client) {
  return client ? ['--extractor-args', `youtube:player_client=${client}`] : [];
}

async function extract(target, client = '', timeout = 30000) {
  const stdout = await runYtDlp([
    '-g',
    '--no-warnings',
    '--no-playlist',
    '--no-progress',
    '--force-ipv4',
    ...cookieArgs(),
    ...clientArgs(client),
    '-f',
    'bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio[ext=m4a]/bestaudio',
    '--',
    target,
  ], timeout);
  const urls = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//.test(line));
  if (!urls.length) throw new Error('No audio stream returned');
  return urls[urls.length - 1];
}

// "Sign in to confirm you're not a bot" means this host's IP is refused by
// YouTube; retrying wastes 10+ seconds per track, so remember it for a while.
// Cloud hosts restart and sleep, so keep the note on the persistent disk too.
const BLOCK_STATE = process.env.DATA_DIR
  ? path.join(path.resolve(process.env.DATA_DIR), 'youtube-block.json')
  : '';

let youtubeBlockedUntil = 0;
if (BLOCK_STATE) {
  try {
    const saved = JSON.parse(fs.readFileSync(BLOCK_STATE, 'utf8'));
    const until = Number(saved?.until) || 0;
    if (until > Date.now()) youtubeBlockedUntil = until;
  } catch {
    /* no note yet */
  }
}

const BOT_CHECK = /sign in to confirm|not a bot|confirm you.{0,4}re not a bot/i;

function youtubeBlocked() {
  return YOUTUBE_DISABLED || Date.now() < youtubeBlockedUntil;
}

let warnedBlocked = false;

// yt-dlp appends a wiki-sized help text to some errors; keep the log line short.
function shortReason(message) {
  return String(message || '')
    .replace(/^ERROR:\s*/i, '')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

// Hosts YouTube refuses cannot play its audio, so callers can list the catalog
// that actually plays there instead of YouTube links that need matching.
export function youtubePlaybackBlocked() {
  return youtubeBlocked();
}

export function audioStatus() {
  return { youtube: youtubeBlocked() ? 'blocked' : 'ok', client: workingClient || 'default' };
}

function markYoutubeBlocked() {
  youtubeBlockedUntil = Date.now() + 6 * 60 * 60_000;
  if (BLOCK_STATE) {
    try {
      fs.mkdirSync(path.dirname(BLOCK_STATE), { recursive: true });
      fs.writeFileSync(BLOCK_STATE, JSON.stringify({ until: youtubeBlockedUntil }));
    } catch {
      /* the note is only an optimisation */
    }
  }
  if (!warnedBlocked) {
    warnedBlocked = true;
    console.warn('[audio] YouTube refuses this host (bot check); playing from SoundCloud instead');
  }
}

// yt-dlp's default (web) client is the one YouTube challenges first from cloud
// hosts; the embedded player often still answers, so try it before giving up.
// Once a client works, keep using it for this process.
const CLIENT_FALLBACK = process.env.YTDLP_YT_CLIENT || 'tv_embedded';
let workingClient = '';

async function fromYouTube(track) {
  const targets = [];
  const direct = directTarget(track);
  if (direct) targets.push(direct);
  const search = searchTarget(track);
  if (!targets.includes(search)) targets.push(search);

  const clients = workingClient ? [workingClient] : ['', CLIENT_FALLBACK];
  let lastError = null;
  let botChecked = false;

  for (const target of targets) {
    for (const client of clients) {
      try {
        const url = await extract(target, client, 15000);
        if (client && client !== workingClient) {
          workingClient = client;
          console.warn(`[audio] YouTube answers the ${client} player client on this host`);
        }
        return url;
      } catch (error) {
        lastError = error;
        if (!BOT_CHECK.test(String(error.message))) break;
        botChecked = true;
      }
    }
    // The bot check is per IP, not per video; another search will not help.
    if (botChecked) break;
  }

  if (botChecked) markYoutubeBlocked();
  throw lastError || new Error('No audio stream returned');
}

// YouTube increasingly refuses datacenter IPs with "Sign in to confirm you're
// not a bot". SoundCloud streams still resolve from those hosts, so play the
// closest match by artist + title instead of failing the whole track.
// SoundCloud still hands out playable formats from hosts YouTube refuses, but
// only some uploads: official label tracks are DRM protected and some clips
// are 30 second previews. Score the formats and skip those.
function scoreFormat(format) {
  const label = `${format.format_id || ''} ${format.format_note || ''} ${format.url || ''}`;
  let score = 0;
  if (/preview/i.test(label)) score -= 100;
  if (format.vcodec && format.vcodec !== 'none') score -= 50;
  if (!/m3u8/i.test(format.protocol || '')) score += 10;
  return score + (Number(format.abr || format.tbr) || 0) / 100;
}

function pickAudioFormat(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : [];
  const audio = formats.filter((format) => format?.url && (!format.vcodec || format.vcodec === 'none'));
  if (!audio.length) return null;
  const best = audio.reduce((winner, format) =>
    scoreFormat(format) > scoreFormat(winner) ? format : winner,
  );
  return scoreFormat(best) < 0 ? null : best;
}

// Uploads far shorter than the track we asked for are previews or clips.
function wrongLength(info, track) {
  const wanted = Number(track.duration) || 0;
  const found = Number(info?.duration) || 0;
  if (!wanted || !found) return false;
  const wantedSeconds = wanted > 10_000 ? wanted / 1000 : wanted;
  return found < wantedSeconds * 0.5 && wantedSeconds - found > 40;
}

async function soundCloudCandidates(query) {
  const stdout = await runYtDlp(
    ['-J', '--flat-playlist', '--no-warnings', '--ignore-errors', `scsearch8:${query}`],
    20000,
  );
  return (JSON.parse(stdout).entries || [])
    .filter((entry) => entry && (entry.webpage_url || entry.url))
    .map((entry) => ({
      url: entry.webpage_url || entry.url,
      duration: Number(entry.duration) || 0,
    }))
    // 30 second label previews dominate the top of a search; checking each one
    // costs a yt-dlp round trip, so drop them from the search listing itself.
    .filter((entry) => !entry.duration || entry.duration >= 35);
}

async function fromSoundCloud(track) {
  // A SoundCloud track already knows its own page; no need to search for it.
  const direct = directTarget(track);
  if (direct && !/youtube\.com|youtu\.be/i.test(direct)) {
    try {
      return await extract(direct);
    } catch {
      /* fall through to a text search */
    }
  }

  const queries = soundCloudQueries(track);
  if (!queries.length) throw new Error('Nothing to search for');

  // Searching the queries one after another cost ~3s per miss; run them at once.
  const debug = process.env.AUDIO_DEBUG === '1';
  const startedAt = Date.now();
  const found = await Promise.allSettled(queries.map((query) => soundCloudCandidates(query)));
  if (debug) console.log(`[audio] ${queries.length} searches: ${Date.now() - startedAt}ms`);
  const candidates = [];
  const seen = new Set();
  for (const result of found) {
    if (result.status !== 'fulfilled') continue;
    for (const entry of result.value) {
      if (seen.has(entry.url)) continue;
      seen.add(entry.url);
      candidates.push(entry);
      if (candidates.length >= 8) break;
    }
    if (candidates.length >= 8) break;
  }
  // Closest length first: full uploads beat radio edits and live cuts.
  const wanted = Number(track.duration) || 0;
  const wantedSeconds = wanted > 10_000 ? wanted / 1000 : wanted;
  if (wantedSeconds) {
    candidates.sort((a, b) => Math.abs(a.duration - wantedSeconds) - Math.abs(b.duration - wantedSeconds));
  }

  // Label uploads are often DRM protected, so several candidates can fail
  // before one plays; check them three at a time instead of one by one.
  const skipped = [];
  const shortlist = candidates.slice(0, 6);
  for (let start = 0; start < shortlist.length; start += 3) {
    const batch = shortlist.slice(start, start + 3);
    const results = await Promise.all(
      batch.map(async (candidate) => {
        try {
          const info = JSON.parse(
            await runYtDlp(['-J', '--no-warnings', '--no-playlist', ...cookieArgs(), '--', candidate.url], 20000),
          );
          if (wrongLength(info, track)) return 'short';
          return pickAudioFormat(info)?.url || 'drm';
        } catch {
          /* DRM protected or unavailable upload */
          return 'error';
        }
      }),
    );
    if (debug) console.log(`[audio] candidates ${start}: ${results.join(',')} (${Date.now() - startedAt}ms)`);
    const playable = results.find((result) => /^https?:/.test(String(result)));
    if (playable) return playable;
    skipped.push(...results);
  }
  throw new Error(
    candidates.length
      ? `No playable SoundCloud match (${candidates.length} candidates: ${skipped.join('/')})`
      : 'SoundCloud found no match',
  );
}

// A prewarm and a play can ask for the same track at once; share one lookup
// instead of running yt-dlp twice.
const inflight = new Map();

async function lookupAudio(track, key) {
  await acquire();
  try {
    let url;
    if (youtubeBlocked()) {
      // The API answers in about a second; yt-dlp stays as the fallback.
      try {
        url = await soundCloudApiStream(track);
        if (!url) throw new Error('no stream');
      } catch {
        url = await fromSoundCloud(track);
      }
    } else {
      try {
        url = await fromYouTube(track);
      } catch (youtubeError) {
        try {
          url = await fromSoundCloud(track);
        } catch (fallbackError) {
          throw new Error(`${fallbackError.message} (YouTube: ${shortReason(youtubeError.message)})`);
        }
      }
    }
    cache.set(key, { url, at: Date.now() });
    if (cache.size > 250) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    return url;
  } finally {
    release();
  }
}

export async function resolveAudio(track) {
  const key = [track.source, track.identifier, track.title, track.artist, track.uri].join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.url;
  const pending = inflight.get(key);
  if (pending) return pending;

  const promise = lookupAudio(track, key);
  inflight.set(key, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}

export async function youtubePlaylist(url, limit = 60) {
  const stdout = await runYtDlp(
    [
      '-J',
      '--flat-playlist',
      '--no-warnings',
      '--ignore-errors',
      '--playlist-end',
      String(limit),
      '--',
      url,
    ],
    60000,
  );
  const data = JSON.parse(stdout);
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter(
    (entry) => entry && entry.id && entry.title,
  );
  const tracks = entries.map((entry) => {
    const artist =
      String(entry.channel || entry.uploader || 'YouTube Music')
        .replace(/\s*-\s*Topic$/i, '')
        .replace(/\s*VEVO$/i, '')
        .trim() || 'YouTube Music';
    const thumbnails = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
    return {
      id: `ytm:${entry.id}`,
      stream: makeToken({
        t: entry.title,
        a: artist,
        s: 'ytmusic',
        u: `https://www.youtube.com/watch?v=${entry.id}`,
        i: entry.id,
        d: Math.round((Number(entry.duration) || 0) * 1000),
      }),
      title: String(entry.title),
      artist,
      duration: Math.round((Number(entry.duration) || 0) * 1000),
      artwork: thumbnails[thumbnails.length - 1]?.url || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`,
      source: 'ytmusic',
      sourceName: 'YouTube Music',
      uri: `https://www.youtube.com/watch?v=${entry.id}`,
      encoded: null,
      isStream: false,
    };
  });
  return {
    name: String(data.title || 'YouTube Music playlist'),
    tracks,
    total: entries.length,
  };
}

// Search fallback used when the Lavalink node is unreachable: yt-dlp talks to
// YouTube directly, so browsing and playback keep working without a node.
export async function searchYouTube(query, limit = 10) {
  const stdout = await runYtDlp(
    ['-J', '--flat-playlist', '--no-warnings', '--ignore-errors', `ytsearch${Math.max(limit, 5)}:${query}`],
    30000,
  );
  const data = JSON.parse(stdout);
  const entries = Array.isArray(data.entries) ? data.entries : [];
  return entries
    .filter((entry) => entry && entry.id && entry.title)
    .slice(0, limit)
    .map((entry) => {
      const artist =
        String(entry.channel || entry.uploader || 'YouTube')
          .replace(/\s*-\s*Topic$/i, '')
          .replace(/\s*VEVO$/i, '')
          .trim() || 'YouTube';
      const thumbnails = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
      const uri = `https://www.youtube.com/watch?v=${entry.id}`;
      return {
        id: `yt:${entry.id}`,
        stream: makeToken({
          t: entry.title,
          a: artist,
          s: 'ytmusic',
          u: uri,
          i: entry.id,
          d: Math.round((Number(entry.duration) || 0) * 1000),
        }),
        title: String(entry.title),
        artist,
        duration: Math.round((Number(entry.duration) || 0) * 1000),
        artwork: thumbnails[thumbnails.length - 1]?.url || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`,
        source: 'ytmusic',
        sourceName: 'YouTube Music',
        uri,
        encoded: null,
        isStream: false,
      };
    });
}

export async function searchSoundCloud(query, limit = 10) {
  try {
    const fast = await soundCloudApiSearch(query, limit);
    if (fast.length) {
      return fast.map((item) => ({
        id: `sc:${item.id}`,
        stream: makeToken({
          t: item.title,
          a: item.artist,
          s: 'soundcloud',
          u: item.permalink,
          i: item.id,
          d: item.duration,
        }),
        title: item.title,
        artist: item.artist,
        duration: item.duration,
        artwork: item.artwork,
        source: 'soundcloud',
        sourceName: 'SoundCloud',
        uri: item.permalink,
        encoded: null,
        isStream: false,
      }));
    }
  } catch {
    /* fall back to yt-dlp */
  }

  const stdout = await runYtDlp(
    ['-J', '--flat-playlist', '--no-warnings', `scsearch${Math.max(limit, 5)}:${query}`],
    25000,
  );
  const data = JSON.parse(stdout);
  const entries = Array.isArray(data.entries) ? data.entries : [];
  return entries
    .filter((entry) => entry && entry.title && entry.url)
    .slice(0, limit)
    .map((entry) => ({
      id: `sc:${entry.id}`,
      stream: makeToken({
        t: entry.title,
        a: entry.uploader || 'SoundCloud',
        s: 'soundcloud',
        u: entry.webpage_url || entry.url,
        i: entry.id,
        d: Math.round((Number(entry.duration) || 0) * 1000),
      }),
      title: entry.title,
      artist: entry.uploader || 'SoundCloud',
      duration: Math.round((Number(entry.duration) || 0) * 1000),
      artwork: entry.thumbnails?.[0]?.url || null,
      source: 'soundcloud',
      sourceName: 'SoundCloud',
      uri: entry.webpage_url || entry.url,
      encoded: null,
      isStream: false,
    }));
}
