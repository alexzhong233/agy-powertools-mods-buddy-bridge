// Injects a pinned top-right shortcut button for Buddy Bridge into Antigravity chat pages via local CDP.
// @author zhongzhaorui
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveDevToolsPortFile(env = process.env, home = homedir(), platform = process.platform) {
  if (env.AGY_DEVTOOLS_PORT_FILE) return env.AGY_DEVTOOLS_PORT_FILE;
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity', 'DevToolsActivePort');
}

function readDebugPort(env = process.env) {
  const portFile = resolveDevToolsPortFile(env);
  if (!existsSync(portFile)) return 0;
  try {
    const firstLine = readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

function fetchJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, timeout: timeoutMs }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function evalOnTarget(wsUrl, expression, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new Error('WebSocket unavailable'));
      return;
    }
    let settled = false;
    let ws;
    let timer;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      finish(err);
      return;
    }
    timer = setTimeout(() => {
      finish(new Error('cdp timeout'));
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      if (settled) return;
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: false },
        }));
      } catch (err) {
        finish(err);
      }
    });
    ws.addEventListener('message', (event) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(event.data || '{}'));
        if (msg.id === 1) {
          finish(null, msg.result?.result?.value);
        }
      } catch {}
    });
    ws.addEventListener('error', (err) => {
      finish(err instanceof Error ? err : new Error('cdp websocket error'));
    });
    ws.addEventListener('close', () => {
      finish(new Error('cdp websocket closed'));
    });
  });
}

function buildInjectScript({ extId, stateKey, title, panelUrl, version }) {
  const cfg = JSON.stringify({ extId, stateKey, title, panelUrl, version });
  return `(() => {
  const CFG = ${cfg};
  const prev = window[CFG.stateKey];
  if (prev && prev.panelUrl === CFG.panelUrl && prev.version === CFG.version && prev.active) {
    if (typeof prev.ensureMounted === 'function') prev.ensureMounted();
    return { status: 'already-mounted' };
  }
  if (prev && typeof prev.cleanup === 'function') {
    try { prev.cleanup(); } catch {}
  }

  const STYLE_ID = CFG.extId + '-pin-style';
  const BTN_ID = CFG.extId + '-pin-btn';
  const DRAWER_ID = CFG.extId + '-pin-drawer';
  const tip = CFG.title;

  const state = {
    active: true,
    panelUrl: CFG.panelUrl,
    version: CFG.version,
    open: false,
    pollTimer: null,
    ensureMounted: null,
    cleanup: null,
  };
  window[CFG.stateKey] = state;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.ptmod-bb-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:7px;background:transparent;color:var(--foreground,#e2e8f0);opacity:.82;cursor:pointer;-webkit-app-region:no-drag;transition:background .12s ease,opacity .12s ease;}',
      '.ptmod-bb-btn:hover,.ptmod-bb-btn[data-open="1"]{opacity:1;background:color-mix(in srgb,var(--foreground,#fff) 10%,transparent);}',
      '.ptmod-bb-btn.ptmod-bb-fallback{position:fixed;top:11px;right:264px;z-index:2147483000;background:var(--card,#18181b);border:1px solid var(--border,rgba(255,255,255,.14));}',
      '.ptmod-bb-drawer{position:fixed;top:46px;right:14px;width:min(620px,calc(100vw - 28px));height:min(780px,calc(100vh - 64px));z-index:2147483500;display:flex;flex-direction:column;border-radius:12px;background:var(--card,var(--background,#14161a));color:var(--foreground,#f1f5f9);border:1px solid var(--border,rgba(255,255,255,.12));box-shadow:0 16px 42px rgba(0,0,0,.42);overflow:hidden;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;}',
      '.ptmod-bb-hdr{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-bottom:1px solid var(--border,rgba(255,255,255,.1));}',
      '.ptmod-bb-title{font-size:13px;font-weight:600;}',
      '.ptmod-bb-acts{display:flex;align-items:center;gap:4px;}',
      '.ptmod-bb-iconbtn{border:1px solid transparent;background:transparent;color:var(--muted-foreground,#94a3b8);border-radius:6px;padding:3px 7px;font-size:11.5px;cursor:pointer;line-height:1.4;}',
      '.ptmod-bb-iconbtn:hover{background:var(--secondary,rgba(255,255,255,.08));color:var(--foreground,#f1f5f9);}',
      '.ptmod-bb-frame{flex:1 1 auto;width:100%;height:100%;border:0;background:transparent;}',
    ].join('\\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function createIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const paths = [
      'M12 4v3',
      'M8 14h.01',
      'M16 14h.01',
      'M9 18h6',
    ];
    const head = document.createElementNS(ns, 'rect');
    head.setAttribute('x', '4');
    head.setAttribute('y', '7');
    head.setAttribute('width', '16');
    head.setAttribute('height', '13');
    head.setAttribute('rx', '3');
    svg.appendChild(head);
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function updateButton() {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.setAttribute('data-open', state.open ? '1' : '0');
    btn.setAttribute('aria-label', tip);
    btn.setAttribute('title', tip);
  }

  function renderDrawer() {
    let drawer = document.getElementById(DRAWER_ID);
    if (!state.open) {
      if (drawer) drawer.remove();
      updateButton();
      return;
    }
    if (!drawer) {
      drawer = document.createElement('div');
      drawer.id = DRAWER_ID;
      drawer.className = 'ptmod-bb-drawer';
      drawer.setAttribute('data-agy-ext-root', CFG.extId);

      const hdr = document.createElement('div');
      hdr.className = 'ptmod-bb-hdr';
      const title = document.createElement('span');
      title.className = 'ptmod-bb-title';
      title.textContent = CFG.title;
      const acts = document.createElement('div');
      acts.className = 'ptmod-bb-acts';

      const iframe = document.createElement('iframe');
      iframe.className = 'ptmod-bb-frame';
      const panelOrigin = (() => {
        try { return new URL(CFG.panelUrl).origin; } catch { return ''; }
      })();
      const syncThemeToFrame = () => {
        if (!panelOrigin) return;
        try {
          const rootStyle = getComputedStyle(document.documentElement);
          const bodyStyle = getComputedStyle(document.body);
          const keys = [
            '--background', '--foreground', '--card', '--card-foreground',
            '--popover', '--popover-foreground', '--sidebar', '--sidebar-foreground',
            '--border', '--input', '--ring', '--primary', '--primary-foreground',
            '--secondary', '--secondary-foreground', '--muted', '--muted-foreground',
            '--accent', '--accent-foreground', '--success', '--warning', '--error',
            '--destructive', '--radius', '--font-sans', '--font-mono',
            '--agy-fw-normal', '--agy-fw-medium', '--agy-fw-semibold',
          ];
          const cssVariables = {};
          for (const k of keys) {
            const v = rootStyle.getPropertyValue(k).trim() || bodyStyle.getPropertyValue(k).trim();
            if (v) cssVariables[k] = v;
          }
          iframe.contentWindow?.postMessage({ type: 'theme-change', payload: { cssVariables } }, panelOrigin);
        } catch {}
      };
      iframe.addEventListener('load', () => {
        syncThemeToFrame();
        setTimeout(syncThemeToFrame, 150);
      });
      iframe.src = CFG.panelUrl;

      const refBtn = document.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'ptmod-bb-iconbtn';
      refBtn.textContent = '刷新';
      refBtn.addEventListener('click', () => { iframe.src = CFG.panelUrl; });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ptmod-bb-iconbtn';
      closeBtn.textContent = '关闭';
      closeBtn.addEventListener('click', () => { state.open = false; renderDrawer(); });

      acts.appendChild(refBtn);
      acts.appendChild(closeBtn);
      hdr.appendChild(title);
      hdr.appendChild(acts);
      drawer.appendChild(hdr);
      drawer.appendChild(iframe);
      document.body.appendChild(drawer);
    }
    updateButton();
  }

  function ensureButton() {
    ensureStyle();
    const moreBtn =
      document.querySelector('button[data-testid="titlebar-more-actions"]') ||
      document.querySelector('button[aria-label="More actions"]');
    const targetParent =
      moreBtn?.parentElement ||
      document.querySelector('button[data-testid="toggle-overview-panel"]')?.parentElement ||
      document.querySelector('button[aria-label="Toggle Overview Panel"]')?.parentElement;
    let btn = document.getElementById(BTN_ID);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = BTN_ID;
      btn.type = 'button';
      btn.className = 'ptmod-bb-btn';
      btn.setAttribute('data-agy-ext-root', CFG.extId);
      btn.appendChild(createIcon());
      btn.addEventListener('click', () => {
        state.open = !state.open;
        renderDrawer();
      });
    }
    if (targetParent) {
      btn.className = 'ptmod-bb-btn';
      if (btn.parentElement !== targetParent) {
        const anchor = moreBtn && moreBtn.parentElement === targetParent ? moreBtn : targetParent.firstElementChild;
        if (anchor) targetParent.insertBefore(btn, anchor);
        else targetParent.appendChild(btn);
      }
    } else if (!btn.parentElement) {
      btn.className = 'ptmod-bb-btn ptmod-bb-fallback';
      document.body.appendChild(btn);
    }
    updateButton();
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && state.open) {
      state.open = false;
      renderDrawer();
    }
  };
  const onPointerDown = (e) => {
    if (!state.open) return;
    const drawer = document.getElementById(DRAWER_ID);
    const btn = document.getElementById(BTN_ID);
    const target = e.target;
    if (drawer && drawer.contains(target)) return;
    if (btn && btn.contains(target)) return;
    state.open = false;
    renderDrawer();
  };
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('pointerdown', onPointerDown, true);

  state.ensureMounted = () => { ensureButton(); };
  state.cleanup = () => {
    state.active = false;
    clearInterval(state.pollTimer);
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.getElementById(BTN_ID)?.remove();
    document.getElementById(DRAWER_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
  };

  ensureButton();
  state.pollTimer = setInterval(() => {
    if (!state.active) return;
    ensureButton();
  }, 4000);
  return { status: 'mounted' };
})()`;
}

export async function forEachChatPage(expr, env = process.env) {
  const dbgPort = readDebugPort(env);
  if (!dbgPort) return;
  const targets = await fetchJson(`http://127.0.0.1:${dbgPort}/json/list`);
  if (!Array.isArray(targets)) return;
  const chatPages = targets.filter(
    (t) => t && t.type === 'page' && t.webSocketDebuggerUrl && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/c\//i.test(String(t.url || ''))
  );
  for (const page of chatPages) {
    try { await evalOnTarget(page.webSocketDebuggerUrl, expr); } catch {}
  }
}

export function createTopBarPin({
  extId = 'agy-powertools-mods-buddy-bridge',
  stateKey = '__ptmodBuddyBridgePinState',
  title = 'Buddy Bridge',
  port,
  token,
  version = '0.2.6',
  env = process.env,
}) {
  let timer = null;
  let running = false;
  let inFlight = false;

  const numPort = Number(port);
  const panelUrl = Number.isInteger(numPort) && numPort > 0
    ? `http://127.0.0.1:${numPort}/${token ? `?token=${encodeURIComponent(token)}` : ''}`
    : '';

  const tick = async () => {
    if (!running || inFlight || !panelUrl) return;
    inFlight = true;
    try {
      const expr = buildInjectScript({ extId, stateKey, title, panelUrl, version: `${version}-pin3` });
      await forEachChatPage(expr, env);
    } catch {} finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (running || !panelUrl) return;
      running = true;
      void tick();
      timer = setInterval(() => { void tick(); }, 3000);
      timer.unref?.();
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
    },
    async unmount() {
      this.stop();
      const expr = `(() => { try { window[${JSON.stringify(stateKey)}]?.cleanup?.(); } catch {} })()`;
      try { await forEachChatPage(expr, env); } catch {}
    },
  };
}
