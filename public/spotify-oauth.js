/* Azusa Music — Spotify OAuth (Authorization Code + PKCE) helpers.
   Pure helpers only; storage/network wiring lives in app.js.
   No client secret is used anywhere: PKCE is designed for public clients. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AzusaSpotifyOAuth = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCOPES = [
    'user-top-read',
    'user-read-recently-played',
    'playlist-read-private',
    'playlist-read-collaborative',
    'user-library-read',
  ].join(' ');

  const UNRESERVED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

  function randomString(length, cryptoObj) {
    const c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    if (!c || !c.getRandomValues) throw new Error('Web Crypto tidak tersedia di browser ini.');
    const bytes = new Uint8Array(length);
    c.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i++) out += UNRESERVED[bytes[i] % UNRESERVED.length];
    return out;
  }

  function base64UrlEncode(bytes) {
    let binary = '';
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
    const b64 = typeof btoa !== 'undefined'
      ? btoa(binary)
      : Buffer.from(binary, 'binary').toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function pkceChallenge(verifier, cryptoObj) {
    const c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    if (!c || !c.subtle || !c.subtle.digest) throw new Error('Web Crypto tidak tersedia di browser ini.');
    const data = new TextEncoder().encode(String(verifier));
    const digest = await c.subtle.digest('SHA-256', data);
    return base64UrlEncode(new Uint8Array(digest));
  }

  function authorizeUrl({ clientId, redirectUri, challenge, state }) {
    const p = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPES,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
    });
    return `https://accounts.spotify.com/authorize?${p.toString()}`;
  }

  function tokenFromResponse(json, previousRefreshToken, nowMs) {
    if (!json || !json.access_token) return null;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    return {
      access_token: json.access_token,
      refresh_token: json.refresh_token || previousRefreshToken || '',
      expires_at: now + Math.max(0, Number(json.expires_in) || 3600) * 1000,
    };
  }

  function isExpiring(token, nowMs, marginMs) {
    if (!token || !token.access_token) return true;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    return !token.expires_at || token.expires_at - now < (marginMs == null ? 60000 : marginMs);
  }

  /* ---- Spotify Web API -> Azusa item mappers ---- */
  function pickImage(images) {
    if (!Array.isArray(images)) return '';
    const withUrl = images.filter((i) => i && i.url);
    if (!withUrl.length) return '';
    // Prefer a mid-size image when dimensions are known.
    const sorted = [...withUrl].sort((a, b) => (b.width || 0) - (a.width || 0));
    return (sorted.find((i) => (i.width || 0) <= 640) || sorted[sorted.length - 1]).url;
  }
  function artistNames(artists) {
    return (Array.isArray(artists) ? artists : [])
      .map((a) => a && a.name).filter(Boolean).join(', ');
  }
  function idFromUri(uri, fallbackId) {
    if (fallbackId) return fallbackId;
    const parts = String(uri || '').split(':');
    return parts.length >= 3 ? parts[2] : '';
  }

  function trackItem(t) {
    if (!t || !t.name) return null;
    const artist = artistNames(t.artists);
    return {
      type: 'track',
      spotifyUri: t.uri || (t.id ? `spotify:track:${t.id}` : ''),
      spotifyId: idFromUri(t.uri, t.id),
      title: t.name,
      artist,
      subtitle: artist,
      thumbnail: pickImage(t.album && t.album.images),
      durationMs: Number(t.duration_ms) || 0,
    };
  }
  function artistItem(a) {
    if (!a || !a.name) return null;
    return {
      type: 'artist',
      spotifyUri: a.uri || (a.id ? `spotify:artist:${a.id}` : ''),
      spotifyId: idFromUri(a.uri, a.id),
      title: a.name,
      subtitle: (a.genres && a.genres[0]) || 'Artist',
      thumbnail: pickImage(a.images),
    };
  }
  function playlistItem(p) {
    if (!p || !p.name) return null;
    const owner = p.owner && (p.owner.display_name || p.owner.id);
    const total = p.tracks && typeof p.tracks.total === 'number' ? p.tracks.total : null;
    return {
      type: 'playlist',
      spotifyUri: p.uri || (p.id ? `spotify:playlist:${p.id}` : ''),
      spotifyId: idFromUri(p.uri, p.id),
      title: p.name,
      subtitle: [owner, total != null ? `${total} lagu` : ''].filter(Boolean).join(' • ') || 'Playlist',
      thumbnail: pickImage(p.images),
    };
  }
  function albumItem(a) {
    if (!a || !a.name) return null;
    return {
      type: 'album',
      spotifyUri: a.uri || (a.id ? `spotify:album:${a.id}` : ''),
      spotifyId: idFromUri(a.uri, a.id),
      title: a.name,
      subtitle: artistNames(a.artists) || 'Album',
      thumbnail: pickImage(a.images),
    };
  }
  function dedupeItems(items) {
    const seen = new Set();
    return (items || []).filter((it) => {
      if (!it) return false;
      const key = it.spotifyUri || `${it.type}|${it.title}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return {
    SCOPES,
    randomString,
    base64UrlEncode,
    pkceChallenge,
    authorizeUrl,
    tokenFromResponse,
    isExpiring,
    trackItem,
    artistItem,
    playlistItem,
    albumItem,
    dedupeItems,
  };
});
