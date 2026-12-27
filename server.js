/* ============================================================
   Azusa Music — backend
   Proxy/normalizer for the YouTube Music InnerTube API, plus
   lyrics (LRCLIB & friends), SponsorBlock segments, a thumbnail
   proxy, and MP3 conversion orchestration (loader.to).

   Layout:
     1. constants & app setup
     2. errors / input validation helpers
     3. upstream HTTP client (timeouts, error mapping)
     4. response cache
     5. InnerTube response parsers
     6. routes (catalog, playback, resolve, download, lyrics, thumb)
     7. 404 / SPA fallback / export

   Accounts (Supabase Auth + Postgres) are handled entirely in
   the browser; this server never sees account tokens or data.
   ============================================================ */
const express = require('express');
const path = require('path');

/* ---------------- 1. constants & app setup ---------------- */

// Every upstream call gets a hard timeout so a hung third party can
// never hang a request (or a Vercel function) with it.
const YTM_TIMEOUT_MS = 12_000; // YouTube Music InnerTube
const LYRICS_TIMEOUT_MS = 4_500; // per lyrics provider (several run in parallel)
const SPONSORBLOCK_TIMEOUT_MS = 8_000;
const DOWNLOAD_TIMEOUT_MS = 15_000; // converter start/poll
const THUMB_TIMEOUT_MS = 10_000;
const THUMB_MAX_BYTES = 5 * 1024 * 1024;

// Cache TTLs for the slow-changing catalog pages.
const HOME_TTL_MS = 10 * 60 * 1000;
const CHARTS_TTL_MS = 30 * 60 * 1000;
const MOODS_TTL_MS = 60 * 60 * 1000;

// Input shapes. IDs are InnerTube identifiers (videoId, playlistId,
// browseId, ...): word characters and dashes only.
const VIDEO_ID_RE = /^[\w-]{6,20}$/;
const ID_RE = /^[\w-]{2,128}$/; // playlistId / browseId / channel id
const PARAMS_RE = /^[\w\-+/=]{1,1024}$/; // opaque InnerTube params token

const app = express();
app.disable('x-powered-by');
// inflate:false — tidak ada route yang membaca req.body (semua GET),
// dan body terkompresi tidak boleh mencapai decoder body-parser
// 2.3.0 (crash proses via trailing bytes sesudah frame gzip valid).
app.use(express.json({ limit: '16kb', inflate: false }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------------- 2. errors / validation helpers ----------------
   All API errors are JSON: { error: "..." } with a meaningful status:
   400 bad input, 404 unknown /api path, 502 upstream failure,
   504 upstream timeout, 500 anything unexpected (message not leaked). */
class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra; // field terstruktur tambahan (mis. reason), tanpa rahasia
  }
}
const badRequest = (message) => {
  throw new HttpError(400, message);
};

function sendError(res, e) {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message, ...(e.extra || {}) });
  // Log server-side for debugging, but strip URLs: upstream URLs can
  // carry API keys (loader.to) and must never end up in logs.
  const detail = String((e && e.message) || e).replace(/https?:\/\/\S+/g, '[url]');
  console.error('[api] unexpected error:', detail);
  return res.status(500).json({ error: 'Internal server error' });
}

/* Wrap an async route handler so thrown HttpErrors (validation,
   upstream mapping) become the JSON error format above. */
const route = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((e) => {
    if (!res.headersSent) sendError(res, e);
  });
};

/**
 * Read one query parameter as a validated string.
 * Throws 400 when a required parameter is missing/empty, the value is
 * not a plain string (e.g. ?q[]=x), it exceeds `max` characters, or it
 * does not match `pattern`. Returns '' for an absent optional parameter.
 */
function queryString(req, name, { required = false, max = 512, pattern = null, trim = false } = {}) {
  let value = req.query[name];
  if (value === undefined || value === '') {
    if (required) badRequest(`Missing required parameter: ${name}`);
    return '';
  }
  if (typeof value !== 'string') badRequest(`Invalid parameter: ${name}`);
  if (trim) value = value.trim();
  if (required && !value) badRequest(`Missing required parameter: ${name}`);
  if (value.length > max) badRequest(`Parameter too long: ${name}`);
  if (pattern && !pattern.test(value)) badRequest(`Invalid parameter: ${name}`);
  return value;
}

/* ---------------- 3. upstream HTTP client ---------------- */
const YTM = 'https://music.youtube.com/youtubei/v1';
const CONTEXT = {
  client: {
    clientName: 'WEB_REMIX',
    clientVersion: '1.20240101.00.00',
    hl: 'id',
    gl: 'ID',
  },
};
const HEADERS = {
  'Content-Type': 'application/json',
  Origin: 'https://music.youtube.com',
  Referer: 'https://music.youtube.com/',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
};

/**
 * fetch() with a hard timeout and uniform error mapping:
 * timeout -> 504, network failure -> 502. HTTP error statuses are
 * returned to the caller, which decides what they mean.
 */
async function fetchTimeout(url, opts = {}, ms = YTM_TIMEOUT_MS) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new HttpError(504, 'Upstream request timed out');
    }
    throw new HttpError(502, 'Upstream request failed');
  }
}

/* One InnerTube call. Non-2xx or non-JSON upstream -> 502. */
async function yt(endpoint, body = {}, timeoutMs = YTM_TIMEOUT_MS) {
  const res = await fetchTimeout(
    `${YTM}/${endpoint}?prettyPrint=false`,
    {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ context: CONTEXT, ...body }),
    },
    timeoutMs
  );
  if (!res.ok) throw new HttpError(502, `YouTube Music request failed (${res.status})`);
  try {
    return await res.json();
  } catch {
    throw new HttpError(502, 'YouTube Music returned an invalid response');
  }
}

/* ---------------- 4. response cache ----------------
   In-memory, per-process (on Vercel: per warm function instance).
   Only successful results are cached — a failure is retried on the
   next request. Concurrent callers share one in-flight fetch. */
const cache = new Map(); // key -> { v, t }
const inFlight = new Map(); // key -> Promise

async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  if (inFlight.has(key)) return inFlight.get(key);
  const pending = (async () => {
    const v = await fn();
    cache.set(key, { v, t: Date.now() });
    return v;
  })();
  inFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    inFlight.delete(key);
  }
}

/* ---------------- 5. InnerTube response parsers ---------------- */

// Deep-search helpers for the deeply nested InnerTube JSON.
function findAll(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const v of obj) findAll(v, key, out);
    return out;
  }
  for (const k of Object.keys(obj)) {
    if (k === key) out.push(obj[k]);
    findAll(obj[k], key, out);
  }
  return out;
}
const findFirst = (obj, key) => findAll(obj, key)[0];

const text = (o) =>
  o && o.runs ? o.runs.map((r) => r.text).join('') : (o && o.simpleText) || '';

function normalizeDuration(s) {
  const t = String(s || '').trim();
  if (/^\d{1,2}(\.\d{2}){1,2}$/.test(t)) return t.replace(/\./g, ':');
  return t;
}

/* Strip "(Official Video)"-style suffixes for display. */
function displayTitle(t) {
  const raw = String(t || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\s*[\(\[]\s*official\s*(hd\s*)?(4k\s*)?(music\s*)?(lyric(s)?\s*)?(audio|video|visualizer|mv)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(official\s*)?(hd\s*)?(music\s*)?(lyric(s)?\s*)?(audio|video|visualizer|mv)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(official\s*)?(4k|hd|hq|8d(?:\s*audio)?|1080p|720p)\s*[\)\]]/gi, '')
    .replace(/\s*-\s*(official|lyric(s)?|audio|video|visualizer|topic).*$/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || raw;
}

function runsInfo(o) {
  // extract artists/albums with browseIds from runs
  const out = [];
  if (!o || !o.runs) return out;
  for (const r of o.runs) {
    const be = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint;
    if (be && be.browseId) out.push({ name: r.text, browseId: be.browseId });
  }
  return out;
}

function upscale(url) {
  if (!url) return url;
  if (url.includes('googleusercontent.com')) return url.replace(/=w\d+-h\d+.*$/, '=w544-h544-l90-rj');
  return url;
}
function thumbs(o) {
  const t = findAll(o, 'thumbnails')
    .flat()
    .filter((x) => x && x.url);
  if (!t.length) return null;
  const best = t.reduce((a, b) => ((b.width || 0) >= (a.width || 0) ? b : a));
  return upscale(best.url);
}

function endpointInfo(nav) {
  if (!nav) return {};
  const we = nav.watchEndpoint;
  const be = nav.browseEndpoint;
  const wpe = nav.watchPlaylistEndpoint;
  if (we) return { videoId: we.videoId, playlistId: we.playlistId };
  if (wpe) return { playlistId: wpe.playlistId, watchPlaylist: true };
  if (be && be.browseId) {
    const id = be.browseId;
    let type = 'browse';
    if (id.startsWith('MPRE')) type = 'album';
    else if (id.startsWith('UC') || id.startsWith('MPLA')) type = 'artist';
    else if (id.startsWith('VL') || id.startsWith('PL') || id.startsWith('RDCLAK')) type = 'playlist';
    return { browseId: id, browseType: type };
  }
  return {};
}

/* --- item parsers: InnerTube renderers -> the flat item shape app.js uses --- */
function parseTwoRow(r) {
  const nav = r.navigationEndpoint || {};
  let info = endpointInfo(nav);
  // title may browse to album/playlist even if overlay is a watchEndpoint
  if (!info.browseId && r.title && r.title.runs) {
    const tNav = r.title.runs[0] && r.title.runs[0].navigationEndpoint;
    const extra = endpointInfo(tNav || {});
    if (extra.browseId) info = { ...info, ...extra };
  }
  let type = 'song';
  if (info.browseType === 'album' || info.browseType === 'playlist' || info.browseType === 'artist') type = info.browseType;
  else if (info.videoId) type = 'song';
  else if (info.playlistId || info.watchPlaylist) type = 'playlist';
  const item = {
    type,
    title: text(r.title),
    subtitle: text(r.subtitle),
    thumbnail: thumbs(r.thumbnailRenderer),
    artists: runsInfo(r.subtitle),
    ...info,
  };
  // circle thumbnails => artist
  if (r.thumbnailRenderer && findFirst(r, 'musicThumbnailRenderer')) {
    const style = findFirst(r, 'musicThumbnailRenderer').thumbnailCrop;
    if (style === 'MUSIC_THUMBNAIL_CROP_CIRCLE') item.type = 'artist';
  }
  return item;
}

function parseListItem(r) {
  const cols = (r.flexColumns || []).map((c) =>
    c.musicResponsiveListItemFlexColumnRenderer ? c.musicResponsiveListItemFlexColumnRenderer.text : null
  );
  const title = cols[0] ? text(cols[0]) : '';
  const subtitle = cols
    .slice(1)
    .map((c) => text(c))
    .filter(Boolean)
    .join(' • ');
  let videoId = null;
  if (r.playlistItemData) videoId = r.playlistItemData.videoId;
  if (!videoId && cols[0] && cols[0].runs) {
    const we = cols[0].runs[0] && cols[0].runs[0].navigationEndpoint && cols[0].runs[0].navigationEndpoint.watchEndpoint;
    if (we) videoId = we.videoId;
  }
  if (!videoId) {
    const we = findFirst(r.overlay || {}, 'watchEndpoint');
    if (we) videoId = we.videoId;
  }
  const navInfo = endpointInfo(r.navigationEndpoint);
  const artists = [];
  const albums = [];
  for (const c of cols.slice(1)) {
    for (const e of runsInfo(c)) {
      if (e.browseId.startsWith('MPRE')) albums.push(e);
      else artists.push(e);
    }
  }
  let type = videoId ? 'song' : navInfo.browseType || 'song';
  const item = {
    type,
    title,
    subtitle,
    videoId,
    thumbnail: thumbs(r.thumbnail),
    artists,
    album: albums[0] || null,
    ...navInfo,
  };
  // duration from fixed column
  const fixed = findFirst(r, 'musicResponsiveListItemFixedColumnRenderer');
  if (fixed) item.duration = normalizeDuration(text(fixed.text));
  return item;
}

function parseSections(contents) {
  const sections = [];
  for (const s of contents || []) {
    const car = s.musicCarouselShelfRenderer;
    const shelf = s.musicShelfRenderer;
    if (car) {
      const header = findFirst(car.header || {}, 'title');
      const items = (car.contents || [])
        .map((c) =>
          c.musicTwoRowItemRenderer
            ? parseTwoRow(c.musicTwoRowItemRenderer)
            : c.musicResponsiveListItemRenderer
            ? parseListItem(c.musicResponsiveListItemRenderer)
            : null
        )
        .filter((x) => x && x.title);
      if (items.length) sections.push({ title: text(header), items });
    } else if (shelf) {
      const items = (shelf.contents || [])
        .map((c) => (c.musicResponsiveListItemRenderer ? parseListItem(c.musicResponsiveListItemRenderer) : null))
        .filter((x) => x && x.title);
      if (items.length) sections.push({ title: text(shelf.title), items, list: true });
    }
  }
  return sections;
}

/* Continuation helpers. Works with both the modern InnerTube format
   (continuationItemRenderer -> continuationEndpoint.continuationCommand.token,
   response carries an appendContinuationItemsAction/continuationItems) and
   the legacy nextContinuationData / sectionListContinuation format. */
function continuationCommandToken(item) {
  return item
    && item.continuationEndpoint
    && item.continuationEndpoint.continuationCommand
    && item.continuationEndpoint.continuationCommand.token;
}
function continuationToken(d) {
  // modern: prefer the continuation that belongs to the sectionList (loads the
  // next page of shelves) over one nested inside a single shelf.
  const sl = findFirst(d, 'sectionListRenderer');
  if (sl && Array.isArray(sl.contents)) {
    for (const item of sl.contents) {
      const cir = item && item.continuationItemRenderer;
      const t = continuationCommandToken(cir);
      if (t) return t;
    }
  }
  for (const item of findAll(d, 'continuationItemRenderer')) {
    const t = continuationCommandToken(item);
    if (t) return t;
  }
  // legacy
  const legacy = findFirst(d, 'nextContinuationData');
  if (legacy && legacy.continuation) return legacy.continuation;
  return null;
}
function continuationContents(d) {
  // modern: appendContinuationItemsAction.continuationItems (or any continuationItems)
  const append = findFirst(d, 'appendContinuationItemsAction');
  if (append && Array.isArray(append.continuationItems)) return append.continuationItems;
  // legacy: sectionListContinuation.contents
  const legacy = findFirst(d, 'sectionListContinuation');
  if (legacy && Array.isArray(legacy.contents)) return legacy.contents;
  // fallback: any continuationItems array present
  const anyItems = findFirst(d, 'continuationItems');
  if (Array.isArray(anyItems)) return anyItems;
  return [];
}

/* ---------------- 6. routes ---------------- */

/* --- catalog: home / charts / moods / search / suggest --- */

app.get('/api/home', route(async (req, res) => {
  const data = await cached('home_ID', HOME_TTL_MS, async () => {
    const d = await yt('browse', { browseId: 'FEmusic_home' });
    let sections = [];
    const sl = findFirst(d, 'sectionListRenderer');
    if (sl) sections = parseSections(sl.contents);
    // Fetch a few continuations for more shelves. The token must be sent
    // in the POST body (`{ continuation: <token> }`), not the query string.
    let token = continuationToken(d) ||
      (sl && sl.continuations && sl.continuations[0] && sl.continuations[0].nextContinuationData
        && sl.continuations[0].nextContinuationData.continuation);
    let n = 0;
    while (token && n < 3) {
      const d2 = await yt('browse', { continuation: token });
      const added = continuationContents(d2);
      if (!added.length) break;
      sections = sections.concat(parseSections(added));
      token = continuationToken(d2);
      n++;
    }
    return { sections };
  });
  res.json(data);
}));

app.get('/api/charts', route(async (req, res) => {
  const data = await cached('charts', CHARTS_TTL_MS, async () => {
    const d = await yt('browse', { browseId: 'FEmusic_charts' });
    const sl = findFirst(d, 'sectionListRenderer');
    return { sections: sl ? parseSections(sl.contents) : [] };
  });
  res.json(data);
}));

app.get('/api/moods', route(async (req, res) => {
  const data = await cached('moods', MOODS_TTL_MS, async () => {
    const d = await yt('browse', { browseId: 'FEmusic_moods_and_genres' });
    const cats = findAll(d, 'musicNavigationButtonRenderer').map((b) => ({
      title: text(b.buttonText),
      color: b.solid ? '#' + (b.solid.leftStripeColor >>> 0).toString(16).padStart(8, '0').slice(2) : null,
      browseId: b.clickCommand && b.clickCommand.browseEndpoint && b.clickCommand.browseEndpoint.browseId,
      params: b.clickCommand && b.clickCommand.browseEndpoint && b.clickCommand.browseEndpoint.params,
    }));
    return { categories: cats.filter((c) => c.browseId) };
  });
  res.json(data);
}));

const SEARCH_PARAMS = {
  songs: 'EgWKAQIIAWoMEA4QChADEAQQCRAF',
  videos: 'EgWKAQIQAWoMEA4QChADEAQQCRAF',
  albums: 'EgWKAQIYAWoMEA4QChADEAQQCRAF',
  artists: 'EgWKAQIgAWoMEA4QChADEAQQCRAF',
  playlists: 'EgeKAQQoAEABagwQDhAKEAMQBBAJEAU=',
};

app.get('/api/search', route(async (req, res) => {
  const q = queryString(req, 'q', { required: true, max: 200, trim: true });
  const filter = queryString(req, 'filter', { max: 20 });
  if (filter && filter !== 'all' && !SEARCH_PARAMS[filter]) {
    badRequest('Invalid parameter: filter');
  }
  const body = { query: q };
  if (filter && SEARCH_PARAMS[filter]) body.params = SEARCH_PARAMS[filter];
  const d = await yt('search', body);
  const sections = [];
  const shelves = findAll(d, 'musicShelfRenderer');
  for (const shelf of shelves) {
    const items = (shelf.contents || [])
      .map((c) => (c.musicResponsiveListItemRenderer ? parseListItem(c.musicResponsiveListItemRenderer) : null))
      .filter((x) => x && x.title);
    if (items.length) sections.push({ title: text(shelf.title), items });
  }
  // Newer general-search layout: flat itemSectionRenderers, one item each
  if (!sections.length) {
    const flat = [];
    const seen = new Set();
    for (const sec of findAll(d, 'itemSectionRenderer')) {
      for (const c of sec.contents || []) {
        if (!c.musicResponsiveListItemRenderer) continue;
        const it = parseListItem(c.musicResponsiveListItemRenderer);
        const key = it.videoId || it.browseId || it.title;
        if (it.title && !seen.has(key)) { seen.add(key); flat.push(it); }
      }
    }
    if (flat.length) sections.push({ title: 'Results', items: flat });
  }
  const top = findFirst(d, 'musicCardShelfRenderer');
  if (top) {
    const info = endpointInfo(findFirst(top.title || {}, 'navigationEndpoint') || (top.title.runs && top.title.runs[0].navigationEndpoint));
    sections.unshift({
      title: 'Top result',
      items: [
        {
          type: info.videoId ? 'song' : info.browseType || 'song',
          title: text(top.title),
          subtitle: text(top.subtitle),
          thumbnail: thumbs(top.thumbnail),
          ...info,
        },
      ],
    });
  }
  res.json({ sections });
}));

app.get('/api/suggest', route(async (req, res) => {
  const q = queryString(req, 'q', { required: true, max: 200, trim: true });
  const d = await yt('music/get_search_suggestions', { input: q });
  const sugg = findAll(d, 'searchSuggestionRenderer').map((s) => text(s.suggestion));
  res.json({ suggestions: sugg });
}));

/* --- playback: queue/radio, related, browse pages, SponsorBlock --- */

/* queue / radio for a song (videoId) or a playlist (playlistId) */
app.get('/api/next', route(async (req, res) => {
  const videoId = queryString(req, 'videoId', { max: 20, pattern: VIDEO_ID_RE });
  const playlistId = queryString(req, 'playlistId', { max: 128, pattern: ID_RE });
  const params = queryString(req, 'params', { max: 1024, pattern: PARAMS_RE });
  if (!videoId && !playlistId) badRequest('Missing required parameter: videoId or playlistId');

  const body = { isAudioOnly: true, tunerSettingValue: 'AUTOMIX_SETTING_NORMAL' };
  if (videoId) {
    body.videoId = videoId;
    body.playlistId = playlistId || `RDAMVM${videoId}`;
    body.watchEndpointMusicSupportedConfigs = {
      watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
    };
  } else {
    body.playlistId = playlistId;
  }
  if (params) body.params = params;
  const d = await yt('next', body);
  const panels = findAll(d, 'playlistPanelVideoRenderer');
  const queue = panels.map((p) => ({
    videoId: p.videoId,
    title: displayTitle(text(p.title)),
    artist: text(p.shortBylineText || p.longBylineText),
    artists: runsInfo(p.longBylineText),
    duration: text(p.lengthText),
    thumbnail: thumbs(p.thumbnail),
    selected: !!p.selected,
  }));
  // lyrics + related browse ids from tabs
  let lyricsBrowseId = null;
  let relatedBrowseId = null;
  for (const tab of findAll(d, 'tabRenderer')) {
    const id = tab.endpoint && tab.endpoint.browseEndpoint && tab.endpoint.browseEndpoint.browseId;
    if (!id) continue;
    if (id.startsWith('MPLYt')) lyricsBrowseId = id;
    if (id.startsWith('MPTRt')) relatedBrowseId = id;
  }
  res.json({ queue, lyricsBrowseId, relatedBrowseId });
}));

app.get('/api/related', route(async (req, res) => {
  const browseId = queryString(req, 'browseId', { required: true, max: 128, pattern: ID_RE });
  const d = await yt('browse', { browseId });
  const sl = findFirst(d, 'sectionListRenderer');
  let sections = sl ? parseSections(sl.contents) : [];
  // some related pages use grids instead of carousels/shelves
  for (const g of findAll(d, 'gridRenderer')) {
    const items = (g.items || [])
      .map((c) => {
        if (c.musicTwoRowItemRenderer) return parseTwoRow(c.musicTwoRowItemRenderer);
        if (c.musicResponsiveListItemRenderer) return parseListItem(c.musicResponsiveListItemRenderer);
        return null;
      })
      .filter((x) => x && x.title);
    if (items.length) sections.push({ title: text(findFirst(g.header || {}, 'title') || {}), items });
  }
  // drop empty sections
  sections = sections.filter((x) => x.items && x.items.length);
  res.json({ sections });
}));

/* album / playlist / artist / mood pages */
async function browsePage(rawId, params) {
  let id = rawId;
  if (/^(PL|RDCLAK|VLPL|OLAK)/.test(id) && !id.startsWith('VL')) id = 'VL' + id;
  const body = { browseId: id };
  if (params) body.params = params;
  const d = await yt('browse', body);

  // header
  let header = null;
  const hResp =
    findFirst(d, 'musicResponsiveHeaderRenderer') ||
    findFirst(d, 'musicDetailHeaderRenderer') ||
    findFirst(d, 'musicImmersiveHeaderRenderer') ||
    findFirst(d, 'musicVisualHeaderRenderer') ||
    findFirst(d, 'musicEditablePlaylistDetailHeaderRenderer');
  if (hResp) {
    header = {
      title: text(hResp.title),
      subtitle: [text(hResp.subtitle), text(hResp.secondSubtitle)].filter(Boolean).join(' • '),
      description: text(hResp.description) || text(findFirst(hResp, 'description') || {}),
      thumbnail: thumbs(hResp.thumbnail || hResp.foregroundThumbnail || {}),
      artists: runsInfo(hResp.subtitle).concat(runsInfo(hResp.straplineTextOne)),
      strapline: text(hResp.straplineTextOne),
    };
    if (!header.thumbnail) header.thumbnail = thumbs(hResp);
  }

  // shuffle/radio playlist ids
  let playlistId = null;
  const wpe = findFirst(d, 'watchPlaylistEndpoint');
  if (wpe) playlistId = wpe.playlistId;

  // track list (musicShelfRenderer or playlistShelfRenderer contents)
  let tracks = [];
  const shelves = findAll(d, 'musicShelfRenderer').concat(findAll(d, 'musicPlaylistShelfRenderer'));
  for (const shelf of shelves) {
    const items = (shelf.contents || [])
      .map((c) => (c.musicResponsiveListItemRenderer ? parseListItem(c.musicResponsiveListItemRenderer) : null))
      .filter((x) => x && x.title);
    if (items.length && items.filter((i) => i.videoId).length >= items.length / 2 && !tracks.length) {
      tracks = items;
    }
  }

  // other sections (carousels: related albums, artist albums etc.)
  let sections = [];
  const sl = findFirst(d, 'sectionListRenderer');
  if (sl) sections = parseSections(sl.contents).filter((s) => !s.list || !tracks.length);
  // for artist pages the first musicShelf (songs) is in sections too; dedupe
  if (tracks.length) sections = sections.filter((s) => !(s.list && s.items[0] && s.items[0].videoId === tracks[0].videoId));

  // grid (mood/genre pages)
  const grids = findAll(d, 'gridRenderer');
  for (const g of grids) {
    const items = (g.items || [])
      .map((c) => (c.musicTwoRowItemRenderer ? parseTwoRow(c.musicTwoRowItemRenderer) : null))
      .filter(Boolean);
    if (items.length) sections.push({ title: text(findFirst(g.header || {}, 'title') || {}), items });
  }

  // fallback thumbnail from first track
  if (header && !header.thumbnail && tracks[0]) header.thumbnail = tracks[0].thumbnail;
  // album pages often omit per-track artist; copy from header
  if (header && tracks.length) {
    const ha = (header.artists && header.artists[0]) || (header.strapline ? { name: header.strapline } : null);
    if (ha && ha.name) {
      tracks = tracks.map((t) => {
        if (t.artist || (t.artists && t.artists.length)) return t;
        return { ...t, artist: ha.name, artists: t.artists && t.artists.length ? t.artists : [ha], artistBrowseId: ha.browseId || t.artistBrowseId };
      });
    }
  }

  return { header, tracks, sections, playlistId };
}

app.get('/api/browse', route(async (req, res) => {
  const id = queryString(req, 'id', { required: true, max: 128, pattern: ID_RE });
  const params = queryString(req, 'params', { max: 1024, pattern: PARAMS_RE });
  res.json(await browsePage(id, params));
}));

/* SponsorBlock segments (skip non-music parts). A 404 from SponsorBlock
   simply means "no segments for this video" and stays a 200. */
app.get('/api/sponsorblock', route(async (req, res) => {
  const videoId = queryString(req, 'videoId', { required: true, max: 20, pattern: VIDEO_ID_RE });
  const cats = encodeURIComponent(JSON.stringify(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']));
  const r = await fetchTimeout(
    `https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(videoId)}&categories=${cats}`,
    {},
    SPONSORBLOCK_TIMEOUT_MS
  );
  if (r.status === 404) return res.json({ segments: [] });
  if (!r.ok) throw new HttpError(502, `SponsorBlock request failed (${r.status})`);
  let arr;
  try {
    arr = await r.json();
  } catch {
    throw new HttpError(502, 'SponsorBlock returned an invalid response');
  }
  const segments = (Array.isArray(arr) ? arr : [])
    // skip-type only, and only community-trusted segments (SponsorBlock
    // recommends ignoring segments with negative votes unless locked)
    .filter((s) => s && s.actionType === 'skip' && Array.isArray(s.segment))
    .filter((s) => s.locked === 1 || s.locked === true || typeof s.votes !== 'number' || s.votes >= 0)
    .map((s) => ({ category: s.category, start: Number(s.segment[0]), end: Number(s.segment[1]) }))
    // valid, sane ranges only
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && s.start >= 0)
    .sort((a, b) => a.start - b.start);
  res.json({ segments });
}));

/* --- background audio stream: direct googlevideo URL for <audio> ---
   The YouTube IFrame gets paused by Chrome when the app is backgrounded
   or the screen locks; a plain <audio> element does not. The player
   endpoint with mobile clients returns adaptiveFormats with direct
   (unsigned) URLs — verified 2026-12-27: IOS 20.10.4 and ANDROID
   20.10.38 both return itag 140 (audio/mp4) whose URL answers Range
   requests with 206. No CORS header is sent, but <audio> playback
   does not need CORS (only WebAudio/canvas reads do), so the browser
   plays the URL directly — no proxying through this server.
   Stream URLs expire after ~6h; cache 45 minutes. Never log the URL. */
const STREAM_TTL_MS = 45 * 60 * 1000;
const STREAM_TIMEOUT_MS = 7_000;
/* Client chain, proven from the VM 2026-12-27 on BLQPNaBklGA (playability
   OK + direct itag 140 + Range 206): ANDROID_VR 1.65.10 only works WITH a
   visitorData (without it: LOGIN_REQUIRED even from a residential-ish VM;
   1.60.19 fails even with one), IOS 20.10.4 and ANDROID 20.10.38 work with
   or without. Dropped after failing from the VM outright:
   TVHTML5_SIMPLY_EMBEDDED_PLAYER (403), WEB_EMBEDDED_PLAYER (ERROR),
   ANDROID_TESTSUITE (UNPLAYABLE), ANDROID_CREATOR / IOS_CREATOR /
   ANDROID_MUSIC / IOS_MUSIC (LOGIN_REQUIRED), TVHTML5 (UNPLAYABLE).
   On Vercel (datacenter IP) IOS/ANDROID without visitorData returned
   LOGIN_REQUIRED for every song, hence visitorData first + VR first. */
const STREAM_CLIENTS = {
  // VISIONOS 1.04 resep NewPipeExtractor (2026-12-27): endpoint
  // youtubei.googleapis.com + t acak + id, UA aplikasi visionOS,
  // X-Goog-Api-Format-Version 2, cpn, visitorData dari visitor_id.
  // Terbukti VM 2 lagu: OK + itag 140 + Range 206. Client pertama.
  visionos104: {
    client: {
      clientName: 'VISIONOS', clientVersion: '1.04', deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1', osName: 'visionOS',
      osVersion: '26.6.0.23O770', hl: 'en', gl: 'US',
    },
    ua: 'com.google.visionos.youtube/1.04 (RealityDevice17,1; visionOS 26.6.0.23O770)',
    newPipe: true,
  },
  // VISIONOS (Apple Vision Pro) 1.02: direct unsigned URLs, no poToken,
  // no JS player — yt-dlp's anonymous default since 2026-08 after
  // ANDROID_VR was shut down. Verified from VM 2026-12-27 on 3 catalog
  // songs (OK + itag 140 + Range 206); datacenter behaviour is the open
  // question this ordering tests. Needs matching client headers.
  visionos: {
    client: {
      clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1', osName: 'visionOS',
      osVersion: '26.5.23O471', hl: 'en', gl: 'US',
    },
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    clientId: '101',
  },
  vr: {
    client: {
      clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus',
      deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L',
      androidSdkVersion: 32, hl: 'en', gl: 'US',
    },
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
  ios: {
    client: {
      clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple',
      deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82',
      hl: 'id', gl: 'ID',
    },
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
  android: {
    client: {
      clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 35,
      osName: 'Android', osVersion: '15', hl: 'id', gl: 'ID',
    },
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip',
  },
};

/* visitorData from a light guide call (2.4KB, vs ~400KB browse). Cached
   20 minutes per process; a LOGIN_REQUIRED round forces a fresh one.
   Only successes are cached (cached()), so a failure retries next time. */
let visitorDataCache = { v: null, t: 0 };
async function getVisitorData(force = false) {
  if (!force && visitorDataCache.v && Date.now() - visitorDataCache.t < 20 * 60 * 1000) {
    return visitorDataCache.v;
  }
  const d = await yt('guide', {}, STREAM_TIMEOUT_MS);
  const vd = (d.responseContext || {}).visitorData || null;
  if (vd) visitorDataCache = { v: vd, t: Date.now() };
  return vd;
}

/* visitorData khusus resep NewPipe: endpoint visitor_id dengan UA
   visionOS. Cache 20 menit; gagal -> null (rantai lama tetap jalan). */
let npVisitorCache = { v: null, t: 0 };
async function getNewPipeVisitorData() {
  if (npVisitorCache.v && Date.now() - npVisitorCache.t < 20 * 60 * 1000) return npVisitorCache.v;
  const def = STREAM_CLIENTS.visionos104;
  const res = await fetchTimeout(
    'https://youtubei.googleapis.com/youtubei/v1/visitor_id?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': def.ua,
        'X-Goog-Api-Format-Version': '2',
      },
      body: JSON.stringify({ context: { client: def.client } }),
    },
    STREAM_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`visitor_id ${res.status}`);
  const d = await res.json();
  const vd = (d.responseContext || {}).visitorData || null;
  if (vd) npVisitorCache = { v: vd, t: Date.now() };
  return vd;
}
function randomToken(n) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  const bytes = require('crypto').randomBytes(n);
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

/* One player attempt. Resolves the stream object, rejects with a short
   status string (never the stream URL) for the final 502 message. */
async function tryStreamClient(videoId, { client, ua, clientId, newPipe }, visitorData, poToken) {
  const c = visitorData ? { ...client, visitorData } : client;
  let res;
  try {
    res = await fetchTimeout(
      newPipe
        ? `https://youtubei.googleapis.com/youtubei/v1/player?t=${randomToken(16)}&id=${encodeURIComponent(videoId)}&prettyPrint=false`
        : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers: newPipe ? {
          'Content-Type': 'application/json',
          'User-Agent': ua,
          'X-Goog-Api-Format-Version': '2',
        } : {
          'Content-Type': 'application/json',
          'User-Agent': ua,
          ...(clientId ? {
            'X-YouTube-Client-Name': clientId,
            'X-YouTube-Client-Version': client.clientVersion,
            ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
          } : {}),
          Origin: 'https://www.youtube.com',
          Referer: 'https://www.youtube.com/',
        },
        body: JSON.stringify(newPipe ? {
          context: { client: c },
          videoId,
          cpn: randomToken(16),
          ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {}),
          contentCheckOk: true,
          racyCheckOk: true,
        } : {
          context: { client: c },
          videoId,
          playbackContext: { contentPlaybackContext: { signatureTimestamp: await getSignatureTimestamp() } },
          ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {}),
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      },
      STREAM_TIMEOUT_MS
    );
  } catch (e) {
    throw new Error(e && e.status === 504 ? 'player request timed out' : 'player request failed');
  }
  if (!res.ok) throw new Error(`player request failed (${res.status})`);
  let d;
  try {
    d = await res.json();
  } catch {
    throw new Error('player returned an invalid response');
  }
  const play = d.playabilityStatus || {};
  const formats = ((d.streamingData || {}).adaptiveFormats || [])
    .filter((f) => f && f.url && String(f.mimeType || '').startsWith('audio/'));
  if (play.status !== 'OK' || !formats.length) {
    throw new Error(`not playable via stream (${play.status || 'no formats'})`);
  }
  // Prefer itag 140 (m4a 128kbps, plays everywhere incl. iOS Safari),
  // then any other mp4 audio, then the best opus/webm.
  const byBitrate = (a, b) => (b.bitrate || 0) - (a.bitrate || 0);
  const pick = formats.find((f) => f.itag === 140)
    || formats.filter((f) => String(f.mimeType).startsWith('audio/mp4')).sort(byBitrate)[0]
    || formats.sort(byBitrate)[0];
  const expiresIn = Number((d.streamingData || {}).expiresInSeconds) || 0;
  return {
    url: pick.url,
    mimeType: pick.mimeType,
    bitrate: pick.bitrate || null,
    itag: pick.itag || null,
    durationSeconds: Number((d.videoDetails || {}).lengthSeconds) || null,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : null,
  };
}


/* --- poToken (proof-of-origin) minting, approved by Ari 2026-12-27 ---
   Datacenter IPs (Vercel) get LOGIN_REQUIRED from every anonymous
   client above. A poToken minted via BotGuard (bgutils-js + jsdom,
   the same flow the web player uses) is the remaining lever: proven
   from the VM 2026-12-27 — integrity token TTL 12h, mint ~1s cold,
   WEB_REMIX/WEB player OK with token + current signatureTimestamp,
   VISIONOS/ANDROID_VR accept the token and still return direct
   itag-140 URLs answering Range 206. Whether it lifts the
   datacenter block is only provable live on Vercel (token may be
   bound to egress IP). Minted lazily, only after the plain chain
   fails, cached per process; any failure falls back to the 502. */
const POT_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
let potMinterCache = { minter: null, t: 0 };
let potMintInFlight = null;
async function mintPoToken(videoId) {
  if (potMinterCache.minter && Date.now() - potMinterCache.t < 6 * 60 * 60 * 1000) {
    return potMinterCache.minter.mintAsWebsafeString(videoId);
  }
  if (!potMintInFlight) {
    potMintInFlight = (async () => {
      const { JSDOM } = require('jsdom');
      const { BotGuardClient, getChallenge } = await import('bgutils-js/botguard');
      const { WebPoMinter } = await import('bgutils-js/webpo');
      const { GOOG_API_KEY } = await import('bgutils-js/utils');
      const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
        url: 'https://www.youtube.com/', pretendToBeVisual: true,
      });
      globalThis.window = dom.window;
      globalThis.document = dom.window.document;
      try {
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
      } catch { /* keep Node navigator */ }
      const challenge = await getChallenge({ requestKey: POT_REQUEST_KEY, fetchFunction: fetch });
      let interpreter = challenge.interpreterJavascript
        && challenge.interpreterJavascript.privateDoNotAccessOrElseSafeScriptWrappedValue;
      if (!interpreter && challenge.interpreterUrl) {
        const u = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        interpreter = await (await fetchTimeout(`https:${u}`, {}, STREAM_TIMEOUT_MS)).text();
      }
      if (!interpreter) throw new Error('no BotGuard interpreter');
      new Function(interpreter)();
      const botguard = await BotGuardClient.create({
        globalName: challenge.globalName, globalObject: globalThis, program: challenge.program,
      });
      const webPoSignalOutput = [];
      const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
      const res = await fetchTimeout(
        'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json+protobuf',
            'x-goog-api-key': GOOG_API_KEY,
            'x-user-agent': 'grpc-web-javascript/0.1',
          },
          body: JSON.stringify([POT_REQUEST_KEY, botguardResponse]),
        },
        STREAM_TIMEOUT_MS
      );
      if (!res.ok) throw new Error(`GenerateIT ${res.status}`);
      const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = await res.json();
      if (!integrityToken) throw new Error('no integrity token');
      const minter = await WebPoMinter.create(
        { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
        webPoSignalOutput
      );
      potMinterCache = { minter, t: Date.now() };
      return minter;
    })().finally(() => { potMintInFlight = null; });
  }
  const minter = await potMintInFlight;
  return minter.mintAsWebsafeString(videoId);
}

/* signatureTimestamp must match the current player JS or web clients
   answer UNPLAYABLE "page needs to be reloaded". Scraped from the
   watch page's base.js, cached 6h, hardcoded fallback. */
let stsCache = { v: 20802, t: 0 };
async function getSignatureTimestamp() {
  if (Date.now() - stsCache.t < 6 * 60 * 60 * 1000 && stsCache.t) return stsCache.v;
  try {
    const page = await (await fetchTimeout('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36' },
    }, STREAM_TIMEOUT_MS)).text();
    const jsUrl = (page.match(/"jsUrl":"([^"]+)"/) || [])[1];
    if (jsUrl) {
      const js = await (await fetchTimeout(`https://www.youtube.com${jsUrl}`, {}, 15_000)).text();
      const sts = Number((js.match(/signatureTimestamp:(\d+)/) || [])[1]);
      if (sts) stsCache = { v: sts, t: Date.now() };
    }
  } catch { /* fallback stays */ }
  if (!stsCache.t) stsCache.t = Date.now();
  return stsCache.v;
}

async function fetchStreamUrl(videoId, clientPot) {
  const statuses = [];
  const attempts = []; // {kind: 'pot-browser'|'biasa'|'pot-server', msg}
  const attempt = async (def, vd, poToken, kind = 'biasa') => {
    try {
      return await tryStreamClient(videoId, def, vd, poToken);
    } catch (e) {
      statuses.push(e.message);
      attempts.push({ kind, msg: e.message });
      return null;
    }
  };
  let vd = null;
  try { vd = await getVisitorData(); } catch { /* fall through without */ }
  // Resep NewPipe VISIONOS 1.04 paling dulu (visitorData-nya sendiri).
  if (process.env.AZUSA_FORCE_POT !== '1') {
    let npVd = null;
    try { npVd = await getNewPipeVisitorData(); } catch { /* coba tanpa */ }
    const np = await attempt(STREAM_CLIENTS.visionos104, npVd || vd, clientPot || undefined,
      clientPot ? 'pot-browser' : 'biasa');
    if (np) return np;
  }
  // Token dari browser user (IP residensial) dicoba paling dulu:
  // eksperimen Ari 2026-12-27, token server tidak mengangkat blokir
  // datacenter. Gagal -> rantai biasa -> mint server -> 502.
  if (clientPot) {
    const hit = await attempt(STREAM_CLIENTS.visionos, vd, clientPot, 'pot-browser')
      || await attempt(STREAM_CLIENTS.vr, vd, clientPot, 'pot-browser');
    if (hit) return hit;
  }
  const forcePot = process.env.AZUSA_FORCE_POT === '1'; // test hook: skip plain chain
  if (vd && !forcePot) {
    // VR first (best datacenter track record), then IOS+ANDROID in
    // parallel, then VR once more with a fresh visitorData in case the
    // cached one got flagged. Worst case ~7+7+7s + guide, under 25s.
    const vis = await attempt(STREAM_CLIENTS.visionos, vd);
    if (vis) return vis;
    const vr = await attempt(STREAM_CLIENTS.vr, vd);
    if (vr) return vr;
    const pair = await Promise.all([
      attempt(STREAM_CLIENTS.ios, vd),
      attempt(STREAM_CLIENTS.android, vd),
    ]);
    const hit = pair.find(Boolean);
    if (hit) return hit;
    try {
      const fresh = await getVisitorData(true);
      if (fresh && fresh !== vd) {
        const retry = await attempt(STREAM_CLIENTS.visionos, fresh)
          || await attempt(STREAM_CLIENTS.vr, fresh);
        if (retry) return retry;
      }
    } catch { /* keep original statuses */ }
  } else if (!forcePot) {
    const pair = await Promise.all([
      attempt(STREAM_CLIENTS.ios, null),
      attempt(STREAM_CLIENTS.android, null),
    ]);
    const hit = pair.find(Boolean);
    if (hit) return hit;
  }
  // Last resort: mint a poToken and retry the direct-URL clients with
  // it. This is the datacenter path; locally it rarely runs.
  try {
    const poToken = await mintPoToken(videoId);
    const withPot = await attempt(STREAM_CLIENTS.visionos, vd, poToken, 'pot-server')
      || await attempt(STREAM_CLIENTS.vr, vd, poToken, 'pot-server');
    if (withPot) return withPot;
  } catch (e) {
    statuses.push(`poToken mint failed (${e.message})`);
    attempts.push({ kind: 'mint-server', msg: e.message });
  }
  // Reason terstruktur buat diagnostik frontend; tidak pernah berisi token.
  const potAttempts = attempts.filter((a) => a.kind === 'pot-browser');
  const loginRequired = (a) => /LOGIN_REQUIRED/.test(a.msg);
  let reason = 'stream-gagal';
  if (clientPot && potAttempts.length && potAttempts.every(loginRequired)) reason = 'pot-ditolak';
  else if (clientPot && potAttempts.length) reason = 'pot-gagal';
  else if (attempts.some((a) => a.kind === 'mint-server')
    && !attempts.some((a) => a.kind !== 'mint-server')) reason = 'mint-server-gagal';
  else if (attempts.length && attempts.every((a) => loginRequired(a) || a.kind === 'mint-server')) reason = 'login-required';
  const codes = [...new Set(attempts.map((a) => (a.msg.match(/\(([A-Z_]+)\)/) || [])[1]).filter(Boolean))];
  throw new HttpError(502,
    `Audio stream unavailable: ${statuses[statuses.length - 1] || 'no client worked'}`,
    { reason, potAttempted: !!clientPot, codes });
}

app.get('/api/stream', route(async (req, res) => {
  const videoId = queryString(req, 'v', { required: true, max: 20, pattern: VIDEO_ID_RE });
  // poToken dari browser user; format websafe base64, jangan pernah di-log.
  const potRaw = typeof req.query.pot === 'string' ? req.query.pot : '';
  // mintAsWebsafeString bgutils menyisakan padding '=' (dan varian '.')
  // di ujung token; regex lama tanpa '=' menolak token sah diam-diam
  // sehingga potAttempted=false (screenshot Ari 2026-12-27).
  const clientPot = /^[A-Za-z0-9_.=-]{20,1024}$/.test(potRaw) ? potRaw : null;
  const data = clientPot
    ? await fetchStreamUrl(videoId, clientPot)
    : await cached(`stream_${videoId}`, STREAM_TTL_MS, () => fetchStreamUrl(videoId));
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.json(data);
}));

/* --- resolve a pasted YouTube / YouTube Music link into an app route --- */
const RESOLVE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
]);

app.get('/api/resolve', route(async (req, res) => {
  const raw = queryString(req, 'url', { required: true, max: 2048, trim: true });
  let u;
  try {
    u = new URL(raw.includes('://') ? raw : 'https://' + raw);
  } catch {
    badRequest('Invalid URL');
  }
  if (!RESOLVE_HOSTS.has(u.hostname)) {
    badRequest('Could not recognize this link. Paste a YouTube Music playlist/album/song link.');
  }
  const list = u.searchParams.get('list');
  const v = u.searchParams.get('v');
  const m = u.pathname.match(/\/(playlist|channel|browse|watch)\/?([^/]*)?/);
  if (list && !v) {
    if (!ID_RE.test(list)) badRequest('Invalid playlist id in link');
    return res.json({ kind: 'playlist', id: list });
  }
  if (v) {
    if (!VIDEO_ID_RE.test(v)) badRequest('Invalid video id in link');
    if (list && !ID_RE.test(list)) badRequest('Invalid playlist id in link');
    return res.json({ kind: 'song', videoId: v, playlistId: list || null });
  }
  if (m && m[1] === 'channel' && m[2]) {
    if (!ID_RE.test(m[2])) badRequest('Invalid channel id in link');
    return res.json({ kind: 'artist', id: m[2] });
  }
  if (m && m[1] === 'browse' && m[2]) {
    if (!ID_RE.test(m[2])) badRequest('Invalid browse id in link');
    return res.json({ kind: m[2].startsWith('MPRE') ? 'album' : 'playlist', id: m[2] });
  }
  badRequest('Could not recognize this link. Paste a YouTube Music playlist/album/song link.');
}));

/* --- import a public Spotify playlist/album via its public embed page ---
   No login, token, cookie, or API key: the embed page HTML carries a
   __NEXT_DATA__ JSON with the entity name and trackList (title +
   subtitle=artist). Embed lists at most ~100 tracks. */
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
app.get('/api/import/spotify', route(async (req, res) => {
  const type = queryString(req, 'type', { required: true, max: 10, pattern: /^(playlist|album)$/ });
  const id = queryString(req, 'id', { required: true, max: 22, pattern: SPOTIFY_ID_RE });
  const data = await cached(`spimport_${type}_${id}`, 10 * 60 * 1000, async () => {
    const r = await fetchTimeout(`https://open.spotify.com/embed/${type}/${id}`, {
      headers: { 'User-Agent': HEADERS['User-Agent'], 'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8' },
    }, 12000);
    if (r.status === 404) throw new HttpError(404, 'Spotify playlist not found (it may be private)');
    if (!r.ok) throw new HttpError(502, `Spotify embed request failed (${r.status})`);
    const html = await r.text();
    const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new HttpError(502, 'Spotify embed returned an unexpected page');
    let entity;
    try {
      entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
    } catch {
      throw new HttpError(502, 'Spotify embed returned invalid data');
    }
    if (!entity || !Array.isArray(entity.trackList)) {
      throw new HttpError(404, 'Spotify playlist not found (it may be private)');
    }
    const tracks = (entity.trackList || [])
      .filter((t) => t && t.title)
      .slice(0, 100)
      .map((t) => ({
        title: String(t.title).slice(0, 300),
        artist: String(t.subtitle || '').replace(/\u00a0/g, ' ').slice(0, 300),
      }));
    if (!tracks.length) throw new HttpError(404, 'Spotify playlist not found (it may be private)');
    return { title: String(entity.name || entity.title || 'Imported playlist').slice(0, 200), type, tracks };
  });
  res.json(data);
}));

/* --- music download via third-party converter (loader.to) ---
   Highest quality MP3 (320kbps). Our server orchestrates the conversion job:
   start -> poll progress -> hand the final direct file URL to the browser.
   The user never sees or visits the third-party site — the file just downloads. */
const LOADER_API = 'https://loader.to/ajax/download.php';
const DL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
// loader.to now gates its download endpoint behind an API key. Supply one via
// the LOADER_API_KEY env var (e.g. a Vercel environment variable) — never commit
// a key to the repo, and never log the request URL (it carries the key).
// Without it we still try the keyless endpoint, which may be rejected.
const LOADER_API_KEY = process.env.LOADER_API_KEY || '';

/* start a conversion job: returns { jobId, progressUrl, title } */
app.get('/api/download-start', route(async (req, res) => {
  const videoId = queryString(req, 'videoId', { required: true, max: 20, pattern: VIDEO_ID_RE });
  const target = encodeURIComponent('https://www.youtube.com/watch?v=' + videoId);
  const u = `${LOADER_API}?format=mp3&url=${target}${LOADER_API_KEY ? `&apikey=${encodeURIComponent(LOADER_API_KEY)}` : ''}`;
  const r = await fetchTimeout(u, { headers: { 'User-Agent': DL_UA, Referer: 'https://loader.to/' } }, DOWNLOAD_TIMEOUT_MS);
  if (!r.ok) {
    // surface the upstream status so the client can tell "service down" apart
    // from "this song refused"
    return res.status(502).json({ error: `converter responded ${r.status}`, upstreamStatus: r.status });
  }
  let d;
  try {
    d = await r.json();
  } catch {
    throw new HttpError(502, 'converter returned a non-JSON response (likely blocked or rate-limited)');
  }
  if (!d || !d.success || !d.id || typeof d.progress_url !== 'string') {
    const reason = (d && (d.text || d.message || d.error)) || 'converter refused this song';
    throw new HttpError(502, String(reason).slice(0, 300));
  }
  res.json({ jobId: d.id, progressUrl: d.progress_url, title: d.title || null });
}));

/* poll job progress: returns { progress (0-1000), done, failed, url, text } */
app.get('/api/download-progress', route(async (req, res) => {
  const purl = queryString(req, 'progressUrl', { required: true, max: 2048 });
  let pu;
  try {
    pu = new URL(purl);
  } catch {
    badRequest('bad progress url');
  }
  // Only poll over HTTPS and only on the converter's known domain family.
  // loader.to rotates the progress host (e.g. p.savenow.to, *.oceansaver.in),
  // so we allow-list the whole family rather than a single host — but keep it
  // a strict allow-list to avoid turning this into an open SSRF proxy.
  const PROGRESS_HOSTS = ['loader.to', 'savenow.to', 'affadaffa.com', 'oceansaver.in'];
  const host = pu.hostname;
  const okHost = pu.protocol === 'https:'
    && !pu.username && !pu.password
    && PROGRESS_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  if (!okHost) badRequest('bad progress url');

  const r = await fetchTimeout(purl, { headers: { 'User-Agent': DL_UA } }, DOWNLOAD_TIMEOUT_MS);
  if (!r.ok) throw new HttpError(502, `converter progress request failed (${r.status})`);
  let d;
  try {
    d = await r.json();
  } catch {
    throw new HttpError(502, 'converter returned a non-JSON progress response');
  }
  const progress = Math.min(1000, Math.max(0, Number(d.progress) || 0));
  const url = typeof d.download_url === 'string' && d.download_url ? d.download_url : null;
  const done = (d.success === 1 || d.success === true) && !!url;
  // The converter reports completion at progress 1000. If it hits 1000 (or
  // flags success/error) without a usable download_url, the job failed —
  // tell the client so it can stop instead of polling until timeout.
  const failed = !done && (progress >= 1000 || d.success === false || d.error || d.status === 'error');
  res.json({
    progress,
    done,
    failed: !!failed,
    url,
    text: d.text || d.message || d.error || '',
  });
}));

/* --- lyrics: multi-strategy matcher ---
   YouTube Music (plain, exact video) + LRCLIB exact (synced preferred),
   then fuzzy LRCLIB / NetEase / Textyl / lyrics.ovh in parallel.
   Individual providers failing is normal (song not in that catalog),
   so each helper returns null instead of throwing; the endpoint only
   errors on bad input. "No lyrics anywhere" is a 200 with nulls. */

function cleanTitle(t) {
  return String(t || '')
    .replace(/\((feat|ft|with|prod)[^)]*\)/gi, '')
    .replace(/\[(feat|ft|with|prod)[^\]]*\]/gi, '')
    .replace(/\((official|lyric|lyrics|audio|video|visualizer|music video|mv|hd|4k|remaster(ed)?( \d{4})?|live|acoustic|explicit|clean)[^)]*\)/gi, '')
    .replace(/\[[^\]]*(official|lyric|audio|video|remaster|visualizer|live|mv)[^\]]*\]/gi, '')
    .replace(/[\(\[]\s*(4k|hd|hq|8d( audio)?|1080p|720p)\s*[\)\]]/gi, '')
    .replace(/\s*-\s*(official|lyric|lyrics|audio|video|visualizer|topic).*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function primaryArtist(a) {
  return String(a || '')
    .split(/\s*[,&•·]\s*|\s+(?:feat\.?|ft\.?|with|x|vs\.?)\s+/i)[0]
    .replace(/\s*-\s*topic$/i, '')
    .trim();
}
function norm(x) {
  return String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, ' ').trim();
}
function simScore(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  const aw = new Set(a.split(' ')), bw = new Set(b.split(' '));
  let hit = 0;
  for (const w of aw) if (bw.has(w)) hit++;
  return hit / Math.max(aw.size, bw.size);
}

async function lyricsOvh(title, artist) {
  if (!title || !artist) return null;
  try {
    const r = await fetchTimeout(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`, {}, LYRICS_TIMEOUT_MS);
    if (!r.ok) return null;
    const j = await r.json();
    const lyr = String(j.lyrics || '').replace(/\r\n/g, '\n').trim();
    return lyr.length > 24 ? lyr : null;
  } catch { return null; }
}

async function neteaseLyrics(title, artist) {
  try {
    const q = `${title} ${artist}`.trim();
    if (!q) return null;
    const r = await fetchTimeout(
      `https://music.163.com/api/search/get/web?s=${encodeURIComponent(q)}&type=1&limit=8`,
      { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' } },
      LYRICS_TIMEOUT_MS
    );
    if (!r.ok) return null;
    const j = await r.json();
    const songs = (((j.result || {}).songs) || []);
    let best = null, bestScore = 0;
    for (const song of songs) {
      const an = (song.artists || []).map((a) => a.name).join(' ');
      const score = simScore(song.name, title) * 2 + simScore(an, artist);
      if (score > bestScore) { bestScore = score; best = song; }
    }
    if (!best || bestScore < 1.4) return null;
    const lr = await fetchTimeout(
      `https://music.163.com/api/song/lyric?id=${encodeURIComponent(best.id)}&lv=1&kv=1&tv=-1`,
      { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' } },
      LYRICS_TIMEOUT_MS
    );
    if (!lr.ok) return null;
    const L = await lr.json();
    const synced = (L.lrc && L.lrc.lyric) || '';
    const hasTime = /\[[0-9]+:[0-9]/.test(synced);
    if (hasTime && synced.length > 40) {
      const plain = synced.replace(/\[[^\]]+\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
      return { synced, plain: plain || null };
    }
    const plain = synced.replace(/\[[^\]]+\]/g, '').trim();
    if (plain.length > 24) return { synced: null, plain };
    return null;
  } catch { return null; }
}

async function lrclibGet(title, artist, duration) {
  try {
    const u = `https://lrclib.net/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}${duration ? `&duration=${Math.round(duration)}` : ''}`;
    const r = await fetchTimeout(u, { headers: { 'User-Agent': 'AzusaMusic/1.0' } }, 4000);
    if (!r.ok) return null;
    const j = await r.json();
    if (j.instrumental) return null;
    return (j.syncedLyrics || j.plainLyrics) ? j : null;
  } catch { return null; }
}
async function lrclibSearch(params) {
  try {
    const qs = new URLSearchParams(params).toString();
    const r = await fetchTimeout(`https://lrclib.net/api/search?${qs}`, { headers: { 'User-Agent': 'AzusaMusic/1.0' } }, 4000);
    if (!r.ok) return [];
    const j = await r.json();
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}
function pickBest(cands, title, artist, duration) {
  const dur = Number(duration) || 0;
  let best = null, bestScore = 0;
  for (const c of cands) {
    if (!c || c.instrumental || (!c.syncedLyrics && !c.plainLyrics)) continue;
    const tScore = simScore(c.trackName || c.name, title);
    let score = tScore * 2 + simScore(c.artistName, artist);
    if (dur && c.duration) {
      const diff = Math.abs(c.duration - dur);
      if (diff <= 2) score += 1.2;
      else if (diff <= 5) score += 0.6;
      else if (diff > 20) score -= 1;
    }
    if (c.syncedLyrics) score += 0.8;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  if (!best) return null;
  if (bestScore >= 1.4) return best;
  if (simScore(best.trackName || best.name, title) >= 0.85 && bestScore >= 0.95) return best;
  return null;
}

async function textylLyrics(title, artist) {
  const q = `${artist || ''} ${title || ''}`.trim();
  if (!q) return null;
  try {
    const r = await fetchTimeout(`https://api.textyl.co/api/lyrics?q=${encodeURIComponent(q)}`, {}, LYRICS_TIMEOUT_MS);
    if (!r.ok) return null;
    const arr = await r.json();
    if (!Array.isArray(arr) || arr.length < 4) return null;
    const synced = arr.map((x) => {
      const sec = Number(x.seconds) || 0;
      const m = Math.floor(sec / 60);
      const s = (sec % 60).toFixed(2).padStart(5, '0');
      return `[${m}:${s}]${x.lyrics || ''}`;
    }).join('\n');
    return synced.length > 40 ? synced : null;
  } catch { return null; }
}

function extractYtmLyrics(d) {
  for (const shelf of findAll(d, 'musicDescriptionShelfRenderer')) {
    const lyr = text(shelf.description);
    if (lyr && lyr.length > 20) return lyr;
  }
  for (const block of findAll(d, 'formattedDescription')) {
    const lyr = text(block);
    if (lyr && lyr.length > 40 && lyr.split('\n').length > 4) return lyr;
  }
  return null;
}

app.get('/api/lyrics', route(async (req, res) => {
  const title = queryString(req, 'title', { required: true, max: 300, trim: true });
  const artist = queryString(req, 'artist', { max: 300, trim: true });
  const browseId = queryString(req, 'browseId', { max: 128, pattern: ID_RE });
  const durationRaw = queryString(req, 'duration', { max: 20 });
  let duration = 0;
  if (durationRaw) {
    duration = Number(durationRaw);
    if (!Number.isFinite(duration) || duration < 0 || duration > 7200) {
      badRequest('Invalid parameter: duration');
    }
  }

  const ct = cleanTitle(title);
  const pa = primaryArtist(artist);
  let tUse = ct || title;
  let aUse = pa || artist;
  const dash = String(tUse).match(/^(.{2,48}?)\s*[-–—]\s+(.+)$/);
  if (dash && (!aUse || simScore(dash[1], aUse) >= 0.45)) {
    aUse = aUse || dash[1];
    tUse = dash[2];
  }

  let synced = null, plain = null, source = null;

  // 1) YouTube Music lyrics for this exact video (plain, but correct)
  if (browseId) {
    try {
      const d = await yt('browse', { browseId }, LYRICS_TIMEOUT_MS);
      const lyr = extractYtmLyrics(d);
      if (lyr) { plain = lyr; source = 'YouTube Music'; }
    } catch { /* optional provider — fall through to the catalogs below */ }
  }

  // 2) LRCLIB exact (synced preferred) — parallel
  const exactHits = await Promise.all([
    lrclibGet(tUse, aUse, duration),
    lrclibGet(tUse, aUse, 0),
    title && title !== tUse ? lrclibGet(cleanTitle(title), pa, 0) : null,
  ]);
  for (const hit of exactHits) {
    if (!hit) continue;
    synced = synced || hit.syncedLyrics || null;
    plain = plain || hit.plainLyrics || null;
    source = synced ? 'LRCLIB' : (source || 'LRCLIB');
    if (synced) break;
  }

  // 3) Fuzzy LRCLIB + other catalogs in parallel when still no synced
  if (!synced) {
    const [s1, s2, s3, ne, ovh, tx] = await Promise.all([
      lrclibSearch({ track_name: tUse, artist_name: aUse }),
      lrclibSearch({ q: `${tUse} ${aUse}`.trim() }),
      lrclibSearch({ track_name: tUse }),
      neteaseLyrics(tUse, aUse),
      plain ? null : lyricsOvh(tUse, aUse),
      textylLyrics(tUse, aUse),
    ]);
    const best = pickBest([].concat(s1 || [], s2 || [], s3 || []), tUse, aUse, duration);
    if (best) {
      synced = best.syncedLyrics || synced;
      plain = plain || best.plainLyrics;
      source = best.syncedLyrics ? 'LRCLIB' : (source || 'LRCLIB');
    }
    if (!synced && ne && ne.synced) {
      synced = ne.synced;
      plain = plain || ne.plain;
      source = 'NetEase';
    } else if (!plain && ne && ne.plain) {
      plain = ne.plain;
      source = source || 'NetEase';
    }
    if (!synced && tx) {
      synced = tx;
      source = 'Textyl';
    }
    if (!synced && !plain && ovh) {
      plain = ovh;
      source = 'lyrics.ovh';
    }
  }

  res.json({ synced: synced || null, plain: plain || null, source });
}));

/* --- album-art proxy so the PiP canvas is not CORS-tainted ---
   Strict host allow-list (exact host or subdomain of the image CDNs),
   HTTPS only, image content-type only, capped size. */
const THUMB_HOSTS = ['ytimg.com', 'ggpht.com', 'googleusercontent.com'];

app.get('/api/thumb', route(async (req, res) => {
  const raw = queryString(req, 'url', { required: true, max: 2048 });
  let u;
  try {
    u = new URL(raw);
  } catch {
    badRequest('Invalid parameter: url');
  }
  const hostOk = THUMB_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  if (u.protocol !== 'https:' || u.username || u.password || !hostOk) {
    badRequest('Invalid parameter: url');
  }
  const r = await fetchTimeout(raw, {
    headers: { 'User-Agent': 'Mozilla/5.0 AzusaMusicThumb/1.0', Accept: 'image/*' },
  }, THUMB_TIMEOUT_MS);
  if (!r.ok) throw new HttpError(502, `Thumbnail request failed (${r.status})`);
  const contentType = r.headers.get('content-type') || '';
  if (!contentType.startsWith('image/')) throw new HttpError(502, 'Thumbnail upstream did not return an image');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > THUMB_MAX_BYTES) throw new HttpError(502, 'Thumbnail too large');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  // allow the canvas to read pixels (cover-colour extraction) without tainting
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(buf);
}));

/* ---------------- 7. 404 / SPA fallback / export ---------------- */

/* Unknown API paths are a real 404 JSON, not the SPA shell. */
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* Malformed JSON bodies etc. also get the JSON error format. */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
  if (err && err.type === 'encoding.unsupported') {
    return res.status(415).json({ error: 'Content encoding not supported' });
  }
  return sendError(res, err);
});

/* Everything else is the SPA (client-side routing). */
app.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => console.log(`Azusa Music running on :${PORT}`));
}
module.exports = app;
