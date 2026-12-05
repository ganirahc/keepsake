// Shared storage + search helpers. Used by the background worker, popup and library.
// Falls back to localStorage when opened outside Chrome extension context (for previewing).
const KS = (() => {
  const hasChrome = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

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

  async function set(key, value) {
    if (hasChrome) return chrome.storage.local.set({ [key]: value });
    try { localStorage.setItem('ks_' + key, JSON.stringify(value)); } catch {}
  }

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const items = () => get('items', []);

  async function addItem(data) {
    const list = await items();
    const item = {
      id: uid(), createdAt: Date.now(), type: 'page',
      title: '', url: '', text: '', note: '', image: '', description: '',
      collection: '', tags: [], ...data,
    };
    list.unshift(item);
    await set('items', list);
    if (item.collection) await addCollection(item.collection);
    return item;
  }

  async function updateItem(id, patch) {
    const list = await items();
    const i = list.findIndex(x => x.id === id);
    if (i < 0) return;
    list[i] = { ...list[i], ...patch };
    await set('items', list);
    if (patch.collection) await addCollection(patch.collection);
    return list[i];
  }

  async function deleteItem(id) {
    await set('items', (await items()).filter(x => x.id !== id));
  }

  const collections = () => get('collections', ['Inspiration', 'Reading', 'Ideas']);

  async function addCollection(name) {
    name = (name || '').trim();
    if (!name) return;
    const list = await collections();
    if (!list.includes(name)) { list.push(name); await set('collections', list); }
  }

  async function deleteCollection(name) {
    await set('collections', (await collections()).filter(c => c !== name));
    const list = await items();
    list.forEach(it => { if (it.collection === name) it.collection = ''; });
    await set('items', list);
  }

  async function importData(data) {
    const list = await items();
    const ids = new Set(list.map(x => x.id));
    let added = 0;
    for (const it of data.items || []) {
      if (it && it.id && !ids.has(it.id)) { list.push(it); added++; }
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    await set('items', list);
    for (const c of data.collections || []) await addCollection(c);
    return added;
  }

  // ---------- text helpers ----------
  const STOP = new Set(('a an and are as at be but by for from has have i if in into is it its of on or so that the their this to was were will with you your we our they he she not no can do does just than then there these those what when where which who why how all any more most some such about also very').split(' '));

  function tokens(s) {
    return (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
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
  };
})();
