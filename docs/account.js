// Account / sync panel for the library page (extension and website).
(() => {
  const S = KS.sync;
  const chip = h('button', { class: 'sync-chip', id: 'accountBtn', title: 'Sync and account' }, 'Sync');
  document.querySelector('.actions').prepend(chip);

  const dlg = h('dialog', { class: 'account' });
  document.body.append(dlg);
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });

  const ago = ts => {
    if (!ts) return 'never';
    const m = Math.round((Date.now() - ts) / 60000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(ts).toLocaleDateString();
  };

  async function paintChip() {
    const i = await S.info();
    const [dot, label] = !i.configured ? ['off', 'Sync: set up']
      : !i.user ? ['off', 'Sign in to sync']
      : i.state === 'syncing' ? ['busy', 'Syncing…']
      : i.state === 'error' || i.error ? ['bad', 'Sync problem']
      : ['ok', 'Synced ' + ago(i.lastSync)];
    chip.replaceChildren(h('span', { class: 'sdot ' + dot }), label);
    return i;
  }

  async function paintDialog() {
    const i = await paintChip();
    let body;
    if (!i.configured) {
      body = [
        h('h2', {}, 'Sync is not set up yet'),
        h('p', { class: 'muted' }, 'Create a free Supabase project, run supabase/schema.sql in it, then paste your project URL and anon key into config.js. The README has the steps. Until then Keepsake works on this device only.'),
      ];
    } else if (!i.user) {
      const email = h('input', { type: 'email', placeholder: 'Email', autocomplete: 'email', required: true });
      const pass = h('input', { type: 'password', placeholder: 'Password (8+ characters)', autocomplete: 'current-password', required: true, minlength: 8 });
      const msg = h('p', { class: 'msg' }, i.message || '');
      const busy = on => dlg.querySelectorAll('button').forEach(b => { b.disabled = on; });
      const go = fn => async e => {
        e.preventDefault();
        if (!email.value.trim() || pass.value.length < 8) { msg.textContent = 'Enter your email and a password of at least 8 characters.'; return; }
        busy(true); msg.textContent = '';
        try {
          const r = await fn(email.value.trim(), pass.value);
          if (r && r.needsConfirm) msg.textContent = 'Check your email and click the confirmation link, then come back and sign in.';
          else { await paintDialog(); toast('Signed in. Syncing…'); }
        } catch (err) { msg.textContent = err.message; }
        busy(false);
      };
      body = [
        h('h2', {}, 'Sync your keeps'),
        h('p', { class: 'muted' }, 'Use the same account on every device. Your existing keeps on this device are uploaded and merged with the ones in your account.'),
        h('form', { class: 'acc-form', onsubmit: go(S.signIn) }, email, pass, msg,
          h('div', { class: 'acc-actions' },
            h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
            h('button', { type: 'button', onclick: go(S.signUp) }, 'Create account'))),
        h('p', { class: 'muted small' }, 'Signing in as a different account replaces the keeps stored on this device with that account’s keeps. Export first if unsure.'),
      ];
    } else {
      body = [
        h('h2', {}, 'Sync'),
        h('p', {}, 'Signed in as ', h('b', {}, i.user.email)),
        h('p', { class: 'muted' }, 'Last synced: ' + ago(i.lastSync)),
        i.error && h('p', { class: 'msg' }, i.error),
        h('div', { class: 'acc-actions' },
          h('button', { class: 'primary', onclick: async () => { await S.run(); await paintDialog(); } }, 'Sync now'),
          h('button', { onclick: async () => { await S.signOut(); await paintDialog(); } }, 'Sign out')),
        h('p', { class: 'muted small' }, 'Signing out keeps your keeps on this device; they just stop syncing.'),
      ];
    }
    dlg.replaceChildren(...body.filter(Boolean), h('button', { class: 'ghost close', onclick: () => dlg.close() }, 'Close'));
  }

  chip.addEventListener('click', async () => { await paintDialog(); dlg.showModal(); });
  S.onStatus(() => { paintChip(); if (dlg.open) paintDialog(); });
  setInterval(paintChip, 30000);
  paintChip();
  S.startAuto();
})();
