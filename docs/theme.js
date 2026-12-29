// Shared by the main site, Radar and Arc. Choose the palette before the first paint.
(function () {
  const root = document.documentElement, key = 'deftools-theme';
  // Subdomains have separate localStorage. Migrate the main site's choice,
  // ignoring conflicting legacy settings from individual tools.
  const localKey = location.hostname.endsWith('.deftools.xyz') ? key + '-shared' : key;
  function share(theme) {
    try {
      document.cookie = key + '=' + theme + '; Domain=deftools.xyz; Path=/; Max-Age=31536000; SameSite=Lax; Secure';
    } catch {}
  }
  function readTheme() {
    try {
      const match = document.cookie.match(/(?:^|;\s*)deftools-theme=(light|dark)(?:;|$)/);
      if (match) return match[1];
    } catch {}
    try {
      const saved = localStorage.getItem(localKey);
      if (saved === 'dark' || saved === 'light') {
        share(saved);
        return saved;
      }
    } catch {}
    return root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  }
  root.dataset.theme = readTheme();

  // Chrome can remember different zoom levels for the four hosts. Carry the
  // rendered desktop scale across an internal navigation in the same window.
  // Never track resizes or counteract zoom commands on the current page.
  function keepDesktopScale() {
    const hosts = ['deftools.xyz', 'aero.deftools.xyz', 'night.deftools.xyz', 'check.deftools.xyz'];
    const here = hosts.indexOf(location.hostname);
    if (here < 0 || window !== window.top || !matchMedia('(pointer:fine)').matches ||
        !CSS.supports('zoom', '1') || !window.navigation) return;
    const key = 'dt-view-' + here;
    const attrs = '; Domain=deftools.xyz; Path=/; SameSite=Strict; Secure; Max-Age=';
    const saved = document.cookie.split('; ').find(c => c.startsWith(key + '='));
    const from = document.referrer && new URL(document.referrer).hostname;
    const ratio = window.devicePixelRatio;
    const fits = factor => factor >= 0.8 && factor <= 1.25 &&
      innerWidth >= 1121 && innerWidth / factor >= 1121;
    let scale = 1;
    if (saved && hosts.includes(from) && from !== location.hostname) {
      document.cookie = key + '=' + attrs + '0';
      const [source, width, density] = saved.slice(key.length + 1).split(':').map(Number);
      const factor = density / ratio;
      // A changed viewport alone could just be a resized window.
      if (hosts[source] === from && Math.abs(width - innerWidth * ratio) <= 4 &&
          fits(factor)) scale = factor;
    } else if (from === location.hostname || performance.getEntriesByType('navigation')[0]?.type === 'reload') {
      const [previous, factor] = (sessionStorage.getItem(key) || '').split(':').map(Number);
      if (previous === ratio && fits(factor)) scale = factor;
    }
    if (Math.abs(scale - 1) > 0.01) {
      root.style.setProperty('--dt-desktop-scale', String(scale));
      sessionStorage.setItem(key, ratio + ':' + scale);
    } else {
      sessionStorage.removeItem(key);
    }
    window.navigation.addEventListener('navigate', event => {
      const url = new URL(event.destination.url);
      const dest = hosts.indexOf(url.hostname);
      if (dest < 0 || dest === here || url.protocol !== 'https:' || innerWidth < 1121 ||
          event.navigationType === 'traverse' || !event.userInitiated) return;
      const dpr = window.devicePixelRatio;
      const width = Math.round(innerWidth * dpr);
      // No page URLs or identifiers. The next host consumes this once.
      document.cookie = 'dt-view-' + dest + '=' + here + ':' + width + ':' +
        (dpr * scale).toFixed(4) + attrs + '15';
    });
  }
  if (location.protocol === 'https:') {
    try { keepDesktopScale(); } catch {} // storage disabled
  }

  const base = document.currentScript.dataset.home || '/';
  const svg = d => '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="' + d + '"/></svg>';
  const sun = 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1 1M18 18l1 1M5 19l1-1M18 6l1-1';
  const moon = 'M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11';

  document.addEventListener('DOMContentLoaded', function () {
    const header = document.querySelector('body > header');
    if (!header) return;
    const extras = [...header.querySelectorAll('.head-links a')];
    const lang = header.querySelector('.lang');
    if (lang) header.after(lang); // retain the existing translation controls
    const account = header.querySelector('.top-inner > .row');
    const primary = [['','Home'],['https://aero.deftools.xyz/','Aero Radar'],['markets.html','Markets'],
      ['stocks.html','Stock Check'],['thesis.html','Thesis'],['check.html','Token Check']];
    const more = [['https://night.deftools.xyz','Night Shift'],
      ['guard.html','Pool Guard'], ['shield.html','Shield'], ['arc.html','Arc fees & pools'],
      ['https://check.deftools.xyz/','Arc Contract Check'],['navigator.html','Niche Navigator'],
      ['directory.html','App directory'], ['kit/','Free kit'],['https://base.org/','Base.org ↗']];
    const route = href => new URL(href, location.href).href.split(/[?#]/)[0].replace(/index\.html$/, '');
    const links = items => items.map(([path, name]) => {
      const href = path.startsWith('https:') ? path : base + path;
      const current = route(href) === route(location.href);
      return '<a href="' + href + '"' + (current ? ' aria-current="page"' : '') + '>' + name + '</a>';
    }).join('');
    header.className = 'dt-head';
    header.innerHTML = `<div class="dt-bar">
      <a class="dt-home" href="${base}" aria-label="deftools home"><svg aria-hidden="true" class="dt-mark" fill="none" viewBox="2 0 34 38" xmlns="http://www.w3.org/2000/svg"><path d="M26 0h9v36h-8v-2.7a15 15 0 1 1-1-23.2V0Zm.2 22a7.9 7.9 0 1 0-15.8 0 7.9 7.9 0 0 0 15.8 0Z" fill="currentColor" fill-rule="evenodd"></path><path d="m18.3 22 9.5-10.6" stroke="currentColor" stroke-width="2.7"></path><circle cx="18.3" cy="22" fill="currentColor" r="3.45"></circle></svg>deftools</a>
      <div class="dt-nav" role="navigation" aria-label="Main">${links(primary)}</div>
      <details class="dt-menu">
        <summary aria-label="All tools"><span>All tools ${svg('M6 9l6 6 6-6')}</span>${svg('M2 8h20M2 16h20')}</summary>
        <div class="dt-pop"><div class="dt-small">${links(primary)}</div>${links(more)}<div class="dt-local"></div></div>
      </details>
      <nav class="dt-support" aria-label="Support"></nav>
      <button type="button" id="theme-btn" class="theme-btn"></button>
    </div>`;
    // Keep contextual links and their IDs (e.g. the Arc network selector).
    const local = header.querySelector('.dt-local');
    const destinations = [...header.querySelectorAll("a")].map(a => a.href);
    for (const a of extras) if (a.id || !destinations.includes(a.href)) local.append(a);
    if (account) {
      account.classList.add('dt-account');
      header.querySelector('.dt-support').after(account);
      const pill = account.querySelector('.pill');
      const label = document.querySelector('.worktag');
      const scale = Number(root.style.getPropertyValue('--dt-desktop-scale')) || 1;
      const narrow = matchMedia('(max-width:' + Math.max(1400, 1400 * scale) + 'px)');
      function placeNetwork() {
        if (narrow.matches) label.after(pill);
        else account.prepend(pill);
      }
      if (pill && label) {
        placeNetwork();
        narrow.addEventListener('change', placeNetwork);
      }
    }
    const menu = header.querySelector('details');
    if (menu.querySelector('.dt-pop > a[aria-current]')) menu.classList.add('has-current');
    const support = header.querySelector('.dt-support');
    const compact = matchMedia('(max-width:680px)');
    function placeSupport() {
      if (compact.matches) menu.querySelector('.dt-pop').append(support);
      else menu.after(support);
    }
    placeSupport();
    compact.addEventListener('change', placeSupport);
    // Reopen at the first tool even after scrolling to the page-specific links.
    menu.addEventListener('toggle', () => {
      if (!menu.open) menu.querySelector('.dt-pop').scrollTop = 0;
    });
    menu.addEventListener('click', e => { if (e.target.closest('a')) menu.open = false; });
    document.addEventListener('click', e => { if (!menu.contains(e.target)) menu.open = false; });
    document.addEventListener('focusin', e => { if (!menu.contains(e.target)) menu.open = false; });
    document.addEventListener('keydown', e => {
      if (menu.open && e.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); }
    });
    const btn = header.querySelector('#theme-btn');
    function paint() {
      const dark = root.dataset.theme === 'dark';
      btn.innerHTML = svg(dark ? sun : moon);
      btn.title = 'Switch to ' + (dark ? 'light' : 'dark') + ' mode';
      btn.setAttribute('aria-label', btn.title);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = dark ? '#101722' : '#ffffff';
    }
    btn.addEventListener('click', () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      share(root.dataset.theme);
      try { localStorage.setItem(localKey, root.dataset.theme); } catch {}
      paint();
    });
    // A cached history entry can predate a change in another tool.
    function syncTheme() {
      root.dataset.theme = readTheme();
      paint();
    }
    window.addEventListener('pageshow', e => { if (e.persisted) syncTheme(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) syncTheme();
    });
    paint();
  });
})();
