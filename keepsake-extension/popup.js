const $ = id => document.getElementById(id);
let draft = { type: 'page', title: '', url: '', text: '', description: '', image: '' };

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  draft.title = tab?.title || '';
  draft.url = tab?.url || '';

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const meta = sel => document.querySelector(sel)?.content || '';
        return {
          selection: String(getSelection() || '').trim(),
          description: meta('meta[property="og:description"]') || meta('meta[name="description"]'),
          image: meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'),
        };
      },
    });
    if (result.selection) { draft.type = 'highlight'; draft.text = result.selection; }
    else { draft.description = result.description; draft.image = result.image; }
  } catch {
    // Chrome internal pages can't be read; we still save the URL and title.
  }

  $('kind').textContent = draft.type;
  $('pTitle').textContent = draft.title || 'Untitled';
  $('pHost').textContent = KS.host(draft.url);
  if (draft.text) { $('pQuote').hidden = false; $('pQuote').textContent = draft.text; }

  const cols = await KS.collections();
  const last = (await chrome.storage.local.get('lastCollection')).lastCollection || '';
  const sel = $('collection');
  sel.append(new Option('— none —', ''));
  cols.forEach(c => sel.append(new Option(c, c)));
  sel.append(new Option('+ New collection…', '__new'));
  sel.value = cols.includes(last) ? last : '';
  $('note').focus();
}

$('collection').addEventListener('change', e => {
  $('newColWrap').hidden = e.target.value !== '__new';
  if (e.target.value === '__new') $('newCol').focus();
});

$('openLibrary').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('library.html') });
  window.close();
});

async function save() {
  let collection = $('collection').value;
  if (collection === '__new') collection = $('newCol').value.trim();
  const tags = $('tags').value.split(',').map(t => t.trim()).filter(Boolean);
  await KS.addItem({ ...draft, note: $('note').value.trim(), collection, tags });
  await chrome.storage.local.set({ lastCollection: collection });
  const btn = $('save');
  btn.textContent = 'Saved ✓';
  btn.disabled = true;
  setTimeout(() => window.close(), 650);
}

$('save').addEventListener('click', save);
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
});

init();
