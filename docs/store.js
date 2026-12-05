// Shared storage + search helpers. Used by the background worker, popup and library.
//
// Data model (local cache, also what gets synced to Supabase by sync.js):
//   items    - every item, INCLUDING deleted ones (kept as tiny "tombstones" so a delete can sync)
//   colrecs  - { name: { updatedAt, deleted } } for collections
//   dirty    - { "item:<id>" | "collection:<name>": 1 } records changed locally but not yet uploaded
// Every change stamps `updatedAt`; when two devices edit the same thing, the newest edit wins.
//
// Works in three places: the extension (chrome.storage.local), and a normal website
// (localStorage), which is how the GitHub Pages version runs.
const KS = (() => {
  const hasChrome = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

  // ---------- raw storage ----------
  async function get(key, fallback) {
    if (hasChrome) {
      const r = await chrome.storage.local.get(key);
      return r[key] ?? fallback;
    }
    try {
      const v = localStorage.getItem('ks_' + key);
      return v ? JSON.parse(v) : fallback;
    } catch { return fallback; }
  }

  async function set(key, value) { return setMany({ [key]: value }); }

  async function getMany(keys) {
    if (hasChrome) return chrome.storage.local.get(keys);
    const out = {};
    for (const k of keys) out[k] = await get(k, undefined);
    return out;
  }

  async function setMany(obj) {
    if (hasChrome) return chrome.storage.local.set(obj);
    for (const [k, v] of Object.entries(obj)) {
      localStorage.setItem('ks_' + k, JSON.stringify(v)); // throws if storage is full: let callers see it
    }
  }

  async function clearAll(keys) {
    if (hasChrome) return chrome.storage.local.remove(keys);
    for (const k of keys) localStorage.removeItem('ks_' + k);
  }

  // ---------- one-at-a-time lock ----------
  // Every read-modify-write goes through this, so two saves at once can't overwrite each other.
  // Uses Web Locks (shared by the popup, library and background worker) when available.
  const chain = {};
  function locked(fn, name = 'store') {
    if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request('keepsake-' + name, fn);
    const next = (chain[name] || Promise.resolve()).then(fn, fn);
    chain[name] = next.catch(() => {});
    return next;
  }

  // ---------- change notifications ----------
  const listeners = new Set();
  const hooks = { onDirty() {} };           // sync.js plugs in here
  const onChange = cb => { listeners.add(cb); return () => listeners.delete(cb); };
  const notify = () => listeners.forEach(cb => { try { cb(); } catch {} });
  const WATCHED = ['items', 'colrecs'];
  if (hasChrome && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && WATCHED.some(k => changes[k])) notify();
    });
  } else if (typeof window !== 'undefined') {
    window.addEventListener('storage', e => { if (e.key && WATCHED.includes(e.key.replace(/^ks_/, ''))) notify(); });
  }

  // ---------- local state ----------
  async function read() {
    const r = await getMany(['items', 'colrecs', 'collections', 'dirty']);
    const s = { items: r.items || [], cols: r.colrecs, dirty: r.dirty || {} };
    let changed = false;
    // Upgrade data saved by version 1.0 (no updatedAt, collections stored as a plain list).
    for (const it of s.items) {
      if (!it.updatedAt) { it.updatedAt = it.createdAt || 1; s.dirty['item:' + it.id] = 1; changed = true; }
    }
    if (!s.cols) {
      s.cols = {};
      const hadList = Array.isArray(r.collections);
      for (const n of (hadList ? r.collections : ['Inspiration', 'Reading', 'Ideas'])) {
        s.cols[n] = { updatedAt: 1, deleted: false };
        if (hadList) s.dirty['collection:' + n] = 1;
      }
      changed = true;
    }
    if (changed) await write(s);
    return s;
  }

  async function write(s, { local = false } = {}) {
    await setMany({ items: s.items, colrecs: s.cols, dirty: s.dirty });
    if (!hasChrome) notify();
    if (local && Object.keys(s.dirty).length) hooks.onDirty();
  }

  const markDirty = (s, kind, id) => { s.dirty[kind + ':' + id] = 1; };

  function ensureCollection(s, name, now) {
    name = (name || '').trim();
    if (!name) return;
    const rec = s.cols[name];
    if (!rec || rec.deleted) {
      s.cols[name] = { updatedAt: now, deleted: false };
      markDirty(s, 'collection', name);
    }
  }

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---------- public data API ----------
  const items = () => locked(async () => {
    const s = await read();
    return s.items.filter(x => !x.deleted).sort((a, b) => b.createdAt - a.createdAt);
  });

  const collections = () => locked(async () => {
    const s = await read();
    return Object.keys(s.cols).filter(n => !s.cols[n].deleted);
  });

  const addItem = data => locked(async () => {
    const s = await read();
    const now = Date.now();
    const item = {
      id: uid(), createdAt: now, type: 'page',
      title: '', url: '', text: '', note: '', image: '', description: '',
      collection: '', tags: [], ...data, updatedAt: now,
    };
    delete item.deleted;
    s.items.unshift(item);
    markDirty(s, 'item', item.id);
    ensureCollection(s, item.collection, now);
    await write(s, { local: true });
    return item;
  });

  const updateItem = (id, patch) => locked(async () => {
    const s = await read();
    const i = s.items.findIndex(x => x.id === id && !x.deleted);
    if (i < 0) return;
    const now = Date.now();
    s.items[i] = { ...s.items[i], ...patch, id, updatedAt: now };
    markDirty(s, 'item', id);
    if (patch.collection) ensureCollection(s, patch.collection, now);
    await write(s, { local: true });
    return s.items[i];
  });

  const deleteItem = id => locked(async () => {
    const s = await read();
    const i = s.items.findIndex(x => x.id === id);
    if (i < 0) return;
    s.items[i] = { id, createdAt: s.items[i].createdAt, deleted: true, updatedAt: Date.now() };
    markDirty(s, 'item', id);
    await write(s, { local: true });
  });

  const addCollection = name => locked(async () => {
    const s = await read();
    ensureCollection(s, name, Date.now());
    await write(s, { local: true });
  });

  const deleteCollection = name => locked(async () => {
    const s = await read();
    const now = Date.now();
    s.cols[name] = { updatedAt: now, deleted: true };
    markDirty(s, 'collection', name);
    for (let i = 0; i < s.items.length; i++) {
      const it = s.items[i];
      if (!it.deleted && it.collection === name) {
        s.items[i] = { ...it, collection: '', updatedAt: now };
        markDirty(s, 'item', it.id);
      }
    }
    await write(s, { local: true });
  });

  const importData = data => locked(async () => {
    const s = await read();
    const ids = new Set(s.items.map(x => x.id));
    const now = Date.now();
    let added = 0;
    for (const it of data.items || []) {
      if (it && it.id && !ids.has(it.id)) {
        const item = { ...it, updatedAt: now };
        delete item.deleted;
        s.items.push(item);
        markDirty(s, 'item', item.id);
        ensureCollection(s, item.collection, now);
        added++;
      }
    }
    for (const c of data.collections || []) ensureCollection(s, c, now);
    await write(s, { local: true });
    return added;
  });

  // ---------- text helpers ----------
  const STOP = new Set(('a an and are as at be but by for from has have i if in into is it its of on or so that the their this to was were will with you your we our they he she not no can do does just than then there these those what when where which who why how all any more most some such about also very').split(' '));

  function tokens(s) {
    return (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .match(/[\p{L}\p{N}]+/gu) || [];
  }

  function host(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  // true when edit distance between a and b is <= 1
  function nearlyEqual(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
  }

  const tokenCache = new WeakMap();
  function fieldTokens(it) {
    let c = tokenCache.get(it);
    if (!c) {
      c = [
        [tokens(it.title), 3],
        [tokens(it.note), 2.5],
        [tokens(it.text + ' ' + it.description), 2],
        [tokens((it.tags || []).join(' ') + ' ' + it.collection), 2],
        [tokens(host(it.url)), 1],
      ];
      tokenCache.set(it, c);
    }
    return c;
  }

  // Forgiving search: exact words, word prefixes, substrings and one-letter typos all match.
  function search(list, q) {
    let qt = tokens(q);
    if (!qt.length) return list;
    const meaningful = qt.filter(t => !STOP.has(t));
    if (meaningful.length) qt = meaningful;
    const phrase = q.trim().toLowerCase();
    return list.map(it => {
      let score = 0, hits = 0;
      for (const t of qt) {
        let best = 0;
        for (const [words, w] of fieldTokens(it)) {
          for (const word of words) {
            if (word === t) best = Math.max(best, w);
            else if (t.length >= 2 && word.startsWith(t)) best = Math.max(best, w * 0.7);
            else if (t.length >= 4 && word.includes(t)) best = Math.max(best, w * 0.5);
            else if (t.length >= 4 && nearlyEqual(word, t)) best = Math.max(best, w * 0.4);
          }
        }
        if (best) hits++;
        score += best;
      }
      if (hits === qt.length) score *= 1.5;
      const blob = [it.title, it.text, it.note].join(' ').toLowerCase();
      if (qt.length > 1 && blob.includes(phrase)) score *= 1.5;
      // Drop items that match less than half of what you typed.
      if (hits / qt.length < 0.5) return { it, score: 0 };
      return { it, score: score * (hits / qt.length) };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).map(x => x.it);
  }

  // "Related ideas": TF-IDF cosine similarity across everything you've saved.
  function related(list, target, n = 6) {
    const docs = list.map(it => {
      const counts = new Map();
      for (const [words, w] of fieldTokens(it)) {
        for (const word of words) {
          if (word.length < 3 || STOP.has(word) || /^\d+$/.test(word)) continue;
          counts.set(word, (counts.get(word) || 0) + w);
        }
      }
      return { it, counts };
    });
    const df = new Map();
    for (const d of docs) for (const word of d.counts.keys()) df.set(word, (df.get(word) || 0) + 1);
    const N = docs.length;
    const vec = d => {
      const v = new Map(); let norm = 0;
      for (const [word, c] of d.counts) {
        const x = c * Math.log(1 + N / df.get(word));
        v.set(word, x); norm += x * x;
      }
      return { v, norm: Math.sqrt(norm) || 1 };
    };
    const td = docs.find(d => d.it.id === target.id);
    if (!td) return [];
    const tv = vec(td);
    const targetHost = host(target.url);
    return docs.filter(d => d.it.id !== target.id).map(d => {
      const dv = vec(d);
      let dot = 0;
      for (const [word, x] of tv.v) { const y = dv.v.get(word); if (y) dot += x * y; }
      let s = dot / (tv.norm * dv.norm);
      if (targetHost && host(d.it.url) === targetHost) s += 0.05;
      if (target.collection && d.it.collection === target.collection) s += 0.05;
      return { it: d.it, s };
    }).filter(x => x.s > 0.06).sort((a, b) => b.s - a.s).slice(0, n).map(x => x.it);
  }

  function toMarkdown(list) {
    return list.map(it => {
      const parts = [`## ${it.title || host(it.url) || 'Untitled'}`];
      if (it.text) parts.push(it.text.split('\n').map(l => '> ' + l).join('\n'));
      if (it.image) parts.push(`![](${it.image})`);
      if (it.note) parts.push(it.note);
      const meta = [];
      if (it.url) meta.push(`Source: ${it.url}`);
      if (it.collection) meta.push(`Collection: ${it.collection}`);
      if (it.tags?.length) meta.push(`Tags: ${it.tags.join(', ')}`);
      if (meta.length) parts.push(meta.join(' · '));
      return parts.join('\n\n');
    }).join('\n\n---\n\n');
  }

  return {
    items, addItem, updateItem, deleteItem, collections, addCollection, deleteCollection,
    importData, search, related, toMarkdown, host, hasChrome,
    onChange, hooks, internal: { locked, read, write, get, set, getMany, setMany, clearAll },
  };
})();
