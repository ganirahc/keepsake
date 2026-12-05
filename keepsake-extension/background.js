importScripts('config.js', 'store.js', 'sync.js');

// Keep devices in step: sync when Chrome starts and every 5 minutes. (Saves sync within seconds.)
function scheduleSync() {
  chrome.alarms.get('keepsake-sync', a => { if (!a) chrome.alarms.create('keepsake-sync', { periodInMinutes: 5 }); });
}
chrome.runtime.onStartup.addListener(() => { scheduleSync(); KS.sync.run(); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'keepsake-sync') KS.sync.run(); });


chrome.runtime.onInstalled.addListener(() => {
  scheduleSync();
  KS.sync.run();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'save-selection', title: 'Save highlight to Keepsake', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'save-image', title: 'Save image to Keepsake', contexts: ['image'] });
    chrome.contextMenus.create({ id: 'save-link', title: 'Save link to Keepsake', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'save-page', title: 'Save this page to Keepsake', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'open-library', title: 'Open Keepsake library', contexts: ['action'] });
  });
});

// Reads the selection and basic metadata from the page. Fails quietly on chrome:// pages.
async function pageMeta(tabId) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const meta = sel => document.querySelector(sel)?.content || '';
        return {
          selection: String(getSelection() || '').trim(),
          description: meta('meta[property="og:description"]') || meta('meta[name="description"]'),
          image: meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'),
        };
      },
    });
    return result || {};
  } catch {
    return {};
  }
}

function flash(tabId, ok = true) {
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#c2410c' : '#991b1b', tabId });
  chrome.action.setBadgeText({ text: ok ? '✓' : '!', tabId });
  setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }), 1500);
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'open-library') {
    chrome.tabs.create({ url: chrome.runtime.getURL('library.html') });
    return;
  }
  const base = { title: tab?.title || '', url: info.pageUrl || tab?.url || '' };
  let item;
  if (info.menuItemId === 'save-selection') {
    // Prefer the live selection (keeps line breaks); fall back to Chrome's flattened copy.
    const meta = tab ? await pageMeta(tab.id) : {};
    item = { ...base, type: 'highlight', text: meta.selection || info.selectionText || '' };
  } else if (info.menuItemId === 'save-image') {
    item = { ...base, type: 'image', image: info.srcUrl };
  } else if (info.menuItemId === 'save-link') {
    item = { type: 'link', url: info.linkUrl, title: info.selectionText || info.linkUrl, description: `Found on ${base.title}` };
  } else {
    const meta = tab ? await pageMeta(tab.id) : {};
    item = { ...base, type: 'page', description: meta.description || '', image: meta.image || '' };
  }
  try {
    await KS.addItem(item);
    if (tab) flash(tab.id);
  } catch {
    if (tab) flash(tab.id, false);
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'quick-save' || !tab) return;
  const meta = await pageMeta(tab.id);
  const item = meta.selection
    ? { type: 'highlight', title: tab.title, url: tab.url, text: meta.selection }
    : { type: 'page', title: tab.title, url: tab.url, description: meta.description || '', image: meta.image || '' };
  try {
    await KS.addItem(item);
    flash(tab.id);
  } catch {
    flash(tab.id, false);
  }
});
