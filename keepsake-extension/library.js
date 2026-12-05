const $ = id => document.getElementById(id);

const TYPES = [
  ['highlight', 'Highlights'],
  ['page', 'Pages'],
  ['image', 'Images'],
  ['link', 'Links'],
  ['note', 'Notes'],
];

const state = { items: [], collections: [], filter: { kind: 'all' }, q: '', openId: null };

// Tiny DOM builder: h('div', {class: 'x', onclick}, 'text', child)
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2000);
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Only render http(s)/data images and links from saved data.
const safeUrl = u => (/^(https?:|data:image\/)/i.test(u || '') ? u : '');

async function load() {
  state.items = await KS.items();
  state.collections = await KS.collections();
  render();
  if (state.openId) openDrawer(state.openId, false);
}

function visible() {
  let list = state.items;
  const f = state.filter;
  if (f.kind === 'type') list = list.filter(i => i.type === f.value);
  if (f.kind === 'collection') list = list.filter(i => i.collection === f.value);
  if (f.kind === 'unsorted') list = list.filter(i => !i.collection);
  return state.q ? KS.search(list, state.q) : list;
}

function navItem(label, count, active, onclick, onremove) {
  return h('button', { class: 'nav-item' + (active ? ' active' : ''), onclick },
    h('span', {}, label),
    h('span', {},
      onremove && h('span', { class: 'x', title: 'Delete collection', onclick: e => { e.stopPropagation(); onremove(); } }, '×'),
      h('span', { class: 'n' }, count)));
}

function renderSide() {
  const f = state.filter;
  const all = state.items;
  const setFilter = nf => () => { state.filter = nf; render(); };
  const side = $('side');
  side.replaceChildren(...[
    h('h3', {}, 'Library'),
    navItem('Everything', all.length, f.kind === 'all', setFilter({ kind: 'all' })),
    navItem('Unsorted', all.filter(i => !i.collection).length, f.kind === 'unsorted', setFilter({ kind: 'unsorted' })),
    h('h3', {}, 'Types'),
    TYPES.map(([t, label]) => navItem(label, all.filter(i => i.type === t).length,
      f.kind === 'type' && f.value === t, setFilter({ kind: 'type', value: t }))),
    h('h3', {}, 'Collections'),
    state.collections.map(c => navItem(c, all.filter(i => i.collection === c).length,
      f.kind === 'collection' && f.value === c, setFilter({ kind: 'collection', value: c }),
      async () => {
        if (!confirm(`Delete collection “${c}”? Items in it are kept, just unsorted.`)) return;
        await KS.deleteCollection(c);
        if (f.kind === 'collection' && f.value === c) state.filter = { kind: 'all' };
        await load();
      })),
    h('form', {
      class: 'add-col',
      onsubmit: async e => {
        e.preventDefault();
        const input = e.target.querySelector('input');
        if (!input.value.trim()) return;
        await KS.addCollection(input.value);
        input.value = '';
        await load();
      },
    }, h('input', { placeholder: '+ New collection' })),
  ].flat());
}

function card(it) {
  const img = safeUrl(it.image);
  return h('button', { class: 'card', onclick: () => openDrawer(it.id) },
    img && h('img', { src: img, loading: 'lazy', alt: '', onerror: e => e.target.remove() }),
    h('div', { class: 'body' },
      it.text && h('blockquote', {}, it.text),
      (it.title && (it.type !== 'highlight' || !it.text)) && h('div', { class: 'title' }, it.title),
      it.description && !it.text && h('div', { class: 'desc' }, it.description),
      it.note && h('div', { class: 'note' }, it.note),
      h('div', { class: 'meta' },
        h('span', { class: 'type-badge' }, it.type),
        KS.host(it.url) && h('span', {}, KS.host(it.url)),
        h('span', {}, '· ' + fmtDate(it.createdAt)),
        it.collection && h('span', { class: 'chip col' }, it.collection),
        (it.tags || []).map(t => h('span', { class: 'chip' }, '#' + t)))));
}

function render() {
  renderSide();
  const f = state.filter;
  const heading = f.kind === 'all' ? 'Everything'
    : f.kind === 'unsorted' ? 'Unsorted'
    : f.kind === 'type' ? TYPES.find(t => t[0] === f.value)[1]
    : f.value;
  $('heading').textContent = state.q ? `“${state.q}”` : heading;
  const list = visible();
  $('count').textContent = `${list.length} item${list.length === 1 ? '' : 's'}`;
  $('grid').replaceChildren(...list.map(card));
  const empty = $('empty');
  empty.hidden = list.length > 0;
  if (!list.length) {
    empty.replaceChildren(state.items.length
      ? h('div', {}, h('h2', {}, 'Nothing matches'), h('p', {}, 'Try fewer or different words.'))
      : h('div', {},
          h('h2', {}, 'Save anything that makes you go “whoa”'),
          h('p', {}, 'Select text on any page → right-click → “Save highlight to Keepsake”.'),
          h('p', {}, 'Or click the Keepsake icon in your toolbar, or press ⌥⇧S to quick-save.')));
  }
}

// ---------- detail drawer ----------
// Edits are collected per item and saved together, so quick edits to the title, note
// and tags (or switching items) can never drop each other.
const pending = new Map();
let saveTimer;
function patchLater(id, patch) {
  pending.set(id, { ...(pending.get(id) || {}), ...patch });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushPending, 400);
}
async function flushPending() {
  clearTimeout(saveTimer);
  const batch = [...pending];
  pending.clear();
  for (const [id, patch] of batch) {
    await KS.updateItem(id, patch);
    const local = state.items.find(i => i.id === id);
    if (local) Object.assign(local, patch);
  }
  if (batch.length) render();
}
window.addEventListener('pagehide', flushPending);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPending(); });

function openDrawer(id, scrollTop = true) {
  if (id !== state.openId) flushPending();
  const it = state.items.find(i => i.id === id);
  if (!it) return closeDrawer();
  state.openId = id;
  const img = safeUrl(it.image);
  const url = safeUrl(it.url);
  const rel = KS.related(state.items, it);

  const colSelect = h('select', {
    onchange: async e => {
      let v = e.target.value;
      if (v === '__new') {
        v = (prompt('New collection name') || '').trim();
        if (!v) { e.target.value = it.collection || ''; return; }
      }
      await KS.updateItem(it.id, { collection: v });
      await load();
    },
  }, h('option', { value: '' }, '— none —'),
     state.collections.map(c => h('option', { value: c, selected: c === it.collection }, c)),
     h('option', { value: '__new' }, '+ New collection…'));

  $('drawerInner').replaceChildren(...[
    h('div', { class: 'd-head' },
      h('span', { class: 'type-badge' }, it.type),
      h('button', { class: 'ghost', onclick: closeDrawer, title: 'Close (Esc)' }, '✕')),
    img && h('img', { src: img, alt: '', onerror: e => e.target.remove() }),
    h('h2', {
      class: 'd-title', contenteditable: 'true', spellcheck: 'false',
      oninput: e => patchLater(it.id, { title: e.target.textContent.trim() }),
    }, it.title || 'Untitled'),
    url && h('a', { class: 'source', href: url, target: '_blank', rel: 'noopener' }, '↗ ' + (KS.host(url) || url)),
    it.text && h('blockquote', {}, it.text),
    it.description && h('p', { class: 'muted' }, it.description),
    h('label', {}, it.type === 'note' ? 'Note' : 'Your thoughts',
      h('textarea', {
        rows: it.type === 'note' ? 8 : 4, placeholder: 'Why did this stand out?',
        oninput: e => patchLater(it.id, { note: e.target.value }),
      }, it.note || '')),
    h('div', { class: 'row' },
      h('label', {}, 'Collection', colSelect),
      h('label', {}, 'Tags (comma separated)',
        h('input', {
          value: (it.tags || []).join(', '),
          oninput: e => patchLater(it.id, { tags: e.target.value.split(',').map(t => t.trim()).filter(Boolean) }),
        }))),
    h('div', { class: 'row' },
      h('span', { class: 'saved-at' }, 'Saved ' + fmtDate(it.createdAt)),
      h('span', { style: 'text-align:right' },
        h('button', { onclick: () => { navigator.clipboard.writeText(KS.toMarkdown([it])); toast('Copied as Markdown'); } }, 'Copy'),
        ' ',
        h('button', {
          class: 'danger',
          onclick: async () => {
            if (!confirm('Delete this item?')) return;
            await KS.deleteItem(it.id);
            closeDrawer();
            await load();
          },
        }, 'Delete'))),
    h('h4', {}, 'Related in your library'),
    rel.length
      ? h('div', { class: 'related' }, rel.map(r => h('button', { class: 'rel', onclick: () => openDrawer(r.id) },
          safeUrl(r.image) && h('img', { src: safeUrl(r.image), alt: '', onerror: e => e.target.remove() }),
          h('div', {},
            h('div', { class: 'rt' }, r.text || r.title || r.note || 'Untitled'),
            h('div', { class: 'rh' }, [r.type, KS.host(r.url), r.collection].filter(Boolean).join(' · '))))))
      : h('p', { class: 'muted' }, 'Save more and connections will show up here.'),
  ].filter(Boolean));
  $('drawer').hidden = false;
  $('scrim').hidden = false;
  if (scrollTop) $('drawer').scrollTop = 0;
}

function closeDrawer() {
  flushPending();
  state.openId = null;
  $('drawer').hidden = true;
  $('scrim').hidden = true;
}

// ---------- events ----------
$('q').addEventListener('input', e => { state.q = e.target.value.trim(); render(); });
$('scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeDrawer();
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || document.activeElement.isContentEditable;
  if (e.key === '/' && !typing) { e.preventDefault(); $('q').focus(); }
});

$('newNote').addEventListener('click', async () => {
  const collection = state.filter.kind === 'collection' ? state.filter.value : '';
  const item = await KS.addItem({ type: 'note', title: 'New note', collection });
  await load();
  openDrawer(item.id);
  document.querySelector('.drawer textarea')?.focus();
});

$('copyMd').addEventListener('click', async () => {
  const list = visible();
  if (!list.length) return toast('Nothing to copy');
  await navigator.clipboard.writeText(KS.toMarkdown(list));
  toast(`Copied ${list.length} item${list.length === 1 ? '' : 's'} as Markdown`);
});

$('exportBtn').addEventListener('click', async () => {
  const data = { app: 'keepsake', version: 1, exportedAt: new Date().toISOString(),
    collections: await KS.collections(), items: await KS.items() };
  const a = h('a', {
    href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })),
    download: `keepsake-backup-${new Date().toISOString().slice(0, 10)}.json`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const added = await KS.importData(JSON.parse(await file.text()));
    toast(`Imported ${added} new item${added === 1 ? '' : 's'}`);
    await load();
  } catch {
    toast('That file is not a Keepsake backup');
  }
  e.target.value = '';
});

// Refresh when something changes elsewhere: another tab, the popup, or a sync from another device.
KS.onChange(() => {
  const editing = document.activeElement.closest?.('.drawer');
  if (!editing) load();
});

load();
