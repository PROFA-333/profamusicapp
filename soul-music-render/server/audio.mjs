import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeToken } from './token.mjs';
import { ensureYtDlp } from './ytdlp.mjs';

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
const MAX_CONCURRENT = 2;

// Optional Netscape cookies file. YouTube asks public hosts to "sign in to
// confirm you're not a bot"; with cookies yt-dlp can answer that itself.
const COOKIE_FILE = process.env.YTDLP_COOKIES_FILE || '';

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

async function extract(target) {
  const stdout = await runYtDlp([
    '-g',
    '--no-warnings',
    '--no-playlist',
    '--no-progress',
    '--force-ipv4',
    ...cookieArgs(),
    '-f',
    'bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio[ext=m4a]/bestaudio',
    '--',
    target,
  ]);
  const urls = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//.test(line));
  if (!urls.length) throw new Error('No audio stream returned');
  return urls[urls.length - 1];
}

// "Sign in to confirm you're not a bot" means this host's IP is refused by
// YouTube; retrying wastes 10+ seconds per track, so remember it for a while.
let youtubeBlockedUntil = 0;
const BOT_CHECK = /sign in to confirm|not a bot|confirm you.{0,4}re not a bot/i;

function youtubeBlocked() {
  return Date.now() < youtubeBlockedUntil;
}

function noteYoutubeError(error) {
  if (BOT_CHECK.test(error.message)) youtubeBlockedUntil = Date.now() + 30 * 60_000;
  return error;
}

async function fromYouTube(track) {
  const direct = directTarget(track);
  if (direct) {
    try {
      return await extract(direct);
    } catch (error) {
      noteYoutubeError(error);
      if (youtubeBlocked()) throw error;
    }
  }
  try {
    return await extract(searchTarget(track));
  } catch (error) {
    throw noteYoutubeError(error);
  }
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

async function fromSoundCloud(track) {
  const query = [track.artist, track.title].filter(Boolean).join(' ').trim();
  if (!query) throw new Error('Nothing to search for');
  const stdout = await runYtDlp(
    ['-J', '--flat-playlist', '--no-warnings', '--ignore-errors', `scsearch5:${query}`],
    25000,
  );
  const candidates = (JSON.parse(stdout).entries || [])
    .map((entry) => entry && (entry.webpage_url || entry.url))
    .filter(Boolean)
    .slice(0, 4);
  for (const candidate of candidates) {
    try {
      const info = JSON.parse(
        await runYtDlp(['-J', '--no-warnings', '--no-playlist', ...cookieArgs(), '--', candidate], 20000),
      );
      const format = pickAudioFormat(info);
      if (format) return format.url;
    } catch {
      /* DRM protected or unavailable upload, try the next match */
    }
  }
  throw new Error('No playable SoundCloud match');
}

export async function resolveAudio(track) {
  const key = [track.source, track.identifier, track.title, track.artist, track.uri].join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.url;

  await acquire();
  try {
    let url;
    if (youtubeBlocked()) {
      url = await fromSoundCloud(track);
    } else {
      try {
        url = await fromYouTube(track);
      } catch (youtubeError) {
        try {
          url = await fromSoundCloud(track);
        } catch {
          throw youtubeError;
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
