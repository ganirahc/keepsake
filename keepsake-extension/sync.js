// Cloud sync through Supabase (https://supabase.com), using plain fetch, no SDK.
// Loaded after config.js and store.js. Adds KS.sync.
//
// How it works:
//  - Sign in with email + password (Supabase Auth). The session is kept in local storage.
//  - Every local change is marked "dirty" by store.js. A sync does three things:
//      1. PULL  rows changed on the server since the last sync (by server time)
//      2. MERGE them in: for the same item, the version with the newest updatedAt wins
//      3. PUSH our dirty rows up (upsert), then clear their dirty flag
//  - Deletes are synced as tiny "deleted" rows, so a delete on one device reaches the others.
(() => {
  const cfg = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG) || {};
  const BASE = String(cfg.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const KEY = String(cfg.SUPABASE_ANON_KEY || '').trim();
  const configured = /^https:\/\/[^/]+/.test(BASE) && KEY.length > 20;

  const { locked, read, write, get, set, clearAll } = KS.internal;
  const PAGE = 1000;       // rows per download page
  const BATCH = 100;       // rows per upload request
  const OVERLAP_MS = 2000; // re-read a little before the cursor, in case of clock/commit ordering

  // ---------- status ----------
  const status = { state: configured ? 'idle' : 'off', message: '', lastSync: 0 };
  const statusListeners = new Set();
  const onStatus = cb => { statusListeners.add(cb); return () => statusListeners.delete(cb); };
  function setStatus(state, message = '') {
    status.state = state; status.message = message;
    statusListeners.forEach(cb => { try { cb({ ...status }); } catch {} });
  }

  // ---------- auth ----------
  const SESSION = 'session';
  const session = () => get(SESSION, null);

  async function authCall(path, body) {
    let res;
    try {
      res = await fetch(BASE + '/auth/v1' + path, {
        method: 'POST',
        headers: { apikey: KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch { throw new Error('Cannot reach the server. Check your internet connection.'); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.msg || j.error_description || j.message || j.error || `Sign-in failed (${res.status})`);
    return j;
  }

  function toSession(j) {
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
      user: { id: j.user.id, email: j.user.email },
    };
  }

  // If a different account signs in on this device, drop the previous account's local copy
  // so the two never get mixed together.
  async function adoptSession(sess) {
    const prev = await get('syncUser', null);
    if (prev && prev !== sess.user.id) {
      await locked(async () => {
        await clearAll(['items', 'colrecs', 'dirty', 'syncCursor', 'collections']);
      });
    }
    await set('syncUser', sess.user.id);
    await set(SESSION, sess);
  }

  async function signIn(email, password) {
    if (!configured) throw new Error('Sync is not set up yet (see config.js).');
    const j = await authCall('/token?grant_type=password', { email, password });
    await adoptSession(toSession(j));
    setStatus('idle');
    return run({ reason: 'signin' });
  }

  async function signUp(email, password) {
    if (!configured) throw new Error('Sync is not set up yet (see config.js).');
    const j = await authCall('/signup', { email, password });
    if (j.access_token && j.user) {
      await adoptSession(toSession(j));
      setStatus('idle');
      return { signedIn: true, result: await run({ reason: 'signup' }) };
    }
    return { signedIn: false, needsConfirm: true };
  }

  async function signOut() {
    await set(SESSION, null);
    setStatus('signedout');
  }

  async function freshToken(force = false) {
    const sess = await session();
    if (!sess) return null;
    if (!force && sess.expires_at * 1000 - Date.now() > 60000) return sess.access_token;
    try {
      const j = await authCall('/token?grant_type=refresh_token', { refresh_token: sess.refresh_token });
      const next = toSession(j);
      await set(SESSION, next);
      return next.access_token;
    } catch (e) {
      // Refresh token no longer valid: the user has to sign in again.
      if (/cannot reach/i.test(e.message)) throw e;
      await set(SESSION, null);
      return null;
    }
  }

  // ---------- REST ----------
  class AuthError extends Error {}

  async function rest(path, opts = {}, retried = false) {
    const token = await freshToken(retried);
    if (!token) throw new AuthError('Signed out');
    let res;
    try {
      res = await fetch(BASE + '/rest/v1/' + path, {
        ...opts,
        headers: { apikey: KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });
    } catch { throw new Error('Cannot reach the server. Check your internet connection.'); }
    if (res.status === 401 && !retried) return rest(path, opts, true);
    if (res.status === 401) throw new AuthError('Signed out');
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (/relation .*records.* does not exist|PGRST205/.test(body)) {
        throw new Error('The database table is missing. Run supabase/schema.sql in your Supabase project.');
      }
      throw new Error(`Server error ${res.status}: ${body.slice(0, 160)}`);
    }
    return res;
  }

  async function pull(since) {
    const rows = [];
    for (let offset = 0; ; offset += PAGE) {
      const q = 'records?select=kind,id,data,updated_at,deleted,server_ts&order=server_ts.asc,kind.asc,id.asc'
        + (since ? '&server_ts=gt.' + encodeURIComponent(since) : '')
        + `&limit=${PAGE}&offset=${offset}`;
      const page = await (await rest(q)).json();
      rows.push(...page);
      if (page.length < PAGE) break;
    }
    return rows;
  }

  // Merge downloaded rows into the local copy. Newest updatedAt wins; ties keep local.
  async function applyRemote(rows) {
    if (!rows.length) return 0;
    return locked(async () => {
      const s = await read();
      const byId = new Map(s.items.map((it, i) => [it.id, i]));
      let changed = 0;
      for (const r of rows) {
        const ts = Number(r.updated_at) || 0;
        if (r.kind === 'item') {
          const i = byId.get(r.id);
          if (i !== undefined && (s.items[i].updatedAt || 0) >= ts) continue;
          const next = r.deleted
            ? { id: r.id, createdAt: (r.data && r.data.createdAt) || 0, deleted: true, updatedAt: ts }
            : { ...(r.data || {}), id: r.id, updatedAt: ts };
          if (i === undefined) { s.items.push(next); byId.set(r.id, s.items.length - 1); }
          else s.items[i] = next;
          delete s.dirty['item:' + r.id];
          changed++;
        } else if (r.kind === 'collection') {
          const cur = s.cols[r.id];
          if (cur && (cur.updatedAt || 0) >= ts) continue;
          s.cols[r.id] = { updatedAt: ts, deleted: !!r.deleted };
          delete s.dirty['collection:' + r.id];
          changed++;
        }
      }
      if (changed) await write(s);
      return changed;
    });
  }

  async function pushDirty(userId) {
    const snapshot = await locked(async () => {
      const s = await read();
      const out = [];
      for (const key of Object.keys(s.dirty)) {
        const cut = key.indexOf(':');
        const kind = key.slice(0, cut), id = key.slice(cut + 1);
        if (kind === 'item') {
          const it = s.items.find(x => x.id === id);
          if (!it) continue;
          const { id: _i, updatedAt, deleted, ...data } = it;
          out.push({ key, row: { user_id: userId, kind, id, data: deleted ? { createdAt: it.createdAt } : data, updated_at: updatedAt, deleted: !!deleted } });
        } else if (kind === 'collection') {
          const rec = s.cols[id];
          if (!rec) continue;
          out.push({ key, row: { user_id: userId, kind, id, data: {}, updated_at: rec.updatedAt, deleted: !!rec.deleted } });
        }
      }
      return out;
    });
    for (let i = 0; i < snapshot.length; i += BATCH) {
      const chunk = snapshot.slice(i, i + BATCH);
      await rest('records?on_conflict=user_id,kind,id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(chunk.map(c => c.row)),
      });
      // Clear the dirty flag, unless the thing was edited again while we were uploading.
      await locked(async () => {
        const s = await read();
        for (const c of chunk) {
          const cur = c.row.kind === 'item' ? s.items.find(x => x.id === c.row.id) : s.cols[c.row.id];
          if (cur && cur.updatedAt === c.row.updated_at) delete s.dirty[c.key];
        }
        await write(s);
      });
    }
    return snapshot.length;
  }

  // ---------- the sync itself ----------
  async function runOnce() {
    const sess = await session();
    if (!sess) { setStatus('signedout'); return { skipped: 'signedout' }; }
    setStatus('syncing');
    try {
      const cursor = await get('syncCursor', '');
      const rows = await pull(cursor);
      const pulled = await applyRemote(rows);
      if (rows.length) {
        const max = rows.reduce((m, r) => (r.server_ts > m ? r.server_ts : m), '');
        await set('syncCursor', new Date(Date.parse(max) - OVERLAP_MS).toISOString());
      }
      const pushed = await pushDirty(sess.user.id);
      status.lastSync = Date.now();
      await set('syncMeta', { lastSync: status.lastSync, error: '' });
      setStatus('idle');
      return { pulled, pushed };
    } catch (e) {
      if (e instanceof AuthError) {
        setStatus('signedout', 'Your session expired. Please sign in again.');
        return { skipped: 'signedout' };
      }
      await set('syncMeta', { ...(await get('syncMeta', {})), error: e.message });
      setStatus('error', e.message);
      return { error: e.message };
    }
  }

  // Serialised across the popup, library and background worker.
  function run() {
    if (!configured) return Promise.resolve({ skipped: 'off' });
    return locked(runOnce, 'sync');
  }

  let timer;
  function soon(delay = 1500) {
    if (!configured) return;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }
  KS.hooks.onDirty = () => soon();

  // A save made in the popup (which closes at once) is noticed by the background worker.
  if (KS.hasChrome && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.dirty) return;
      const before = changes.dirty.oldValue || {}, after = changes.dirty.newValue || {};
      if (Object.keys(after).some(k => !(k in before))) soon();
    });
  }

  // For pages: sync now, when the tab becomes visible again, and once a minute while visible.
  function startAuto() {
    if (!configured || typeof document === 'undefined') return;
    run();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); });
    window.addEventListener('online', () => run());
    setInterval(() => { if (document.visibilityState === 'visible') run(); }, 60000);
  }

  const info = async () => ({
    ...status,
    configured,
    user: (await session())?.user || null,
    lastSync: status.lastSync || (await get('syncMeta', {})).lastSync || 0,
    error: (await get('syncMeta', {})).error || '',
  });

  KS.sync = { configured, signIn, signUp, signOut, run, soon, startAuto, onStatus, info, session };
})();
