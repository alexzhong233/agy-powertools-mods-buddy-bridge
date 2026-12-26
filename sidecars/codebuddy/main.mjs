import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as codebuddyServiceModule from '../../lib/codebuddy-service.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-ui.mjs';
import { createTopBarPin } from '../../lib/cdp-pin.mjs';
import { createSidebarCacheTint } from '../../lib/cdp-cache-tint.mjs';

const createCodebuddyService = typeof codebuddyServiceModule.default === 'function'
  ? codebuddyServiceModule.default
  : codebuddyServiceModule.createCodebuddyService;

function firstEnvironmentValue(env, names) {
  for (const name of names) {
    const value = env?.[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function resolvePort(env) {
  const raw = firstEnvironmentValue(env, [
    'ANTIGRAVITY_SIDECAR_WEB_PORT',
    'SIDECAR_WEB_PORT',
    'AGY_SIDECAR_WEB_PORT',
    'PORT'
  ]);
  if (!raw) return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Sidecar web UI port must be an integer from 0 to 65535');
  }
  return port;
}

function resolveToken(env) {
  return firstEnvironmentValue(env, [
    'ANTIGRAVITY_SIDECAR_UI_TOKEN',
    'ANTIGRAVITY_SIDECAR_WEB_UI_TOKEN',
    'SIDECAR_UI_TOKEN',
    'AGY_SIDECAR_UI_TOKEN',
    'SIDECAR_TOKEN'
  ]);
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

async function startCodebuddySidecar() {
  const env = process.env;
  const token = resolveToken(env);
  if (!token) {
    throw new Error('Missing Antigravity sidecar UI token');
  }

  const port = resolvePort(env);
  const version = env.AGY_CODEBUDDY_MOD_VERSION || 'dev';
  if (typeof createCodebuddyService !== 'function') {
    throw new Error('CodeBuddy service module does not export createCodebuddyService');
  }
  const service = await createCodebuddyService({ env, version });
  if (!service || typeof service !== 'object') {
    throw new Error('CodeBuddy service initialization failed');
  }

  const server = await startSidecarWebUi({
    port,
    token,
    version,
    service,
    env
  });

  const address = server.address();
  const listeningPort = address && typeof address === 'object' ? address.port : port;
  console.log(`[codebuddy] sidecar web UI listening on http://127.0.0.1:${listeningPort}`);

  const topBarPin = createTopBarPin({ port: listeningPort, token, version, env });
  const sidebarCacheTint = createSidebarCacheTint({ version, env });
  const initialSettings = service.settings?.get?.() || {};
  if (initialSettings.pinTopBar !== false) topBarPin.start();
  if (initialSettings.sidebarCacheTint !== false) sidebarCacheTint.start();
  const unsubscribePin = typeof service.settings?.subscribe === 'function'
    ? service.settings.subscribe((next) => {
        if (next?.pinTopBar !== false) topBarPin.start();
        else void topBarPin.unmount();
        if (next?.sidebarCacheTint !== false) sidebarCacheTint.start();
        else void sidebarCacheTint.unmount();
      })
    : null;

  let shuttingDown = false;

  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    unsubscribePin?.();
    topBarPin.stop();
    sidebarCacheTint.stop();
    console.log(`[codebuddy] received ${signal}; shutting down`);

    const forceExit = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {}
      process.exit(1);
    }, 5000);
    forceExit.unref?.();

    let failed = false;
    try {
      server.closeIdleConnections?.();
      await new Promise(resolveClose => {
        server.close(error => {
          if (error) {
            failed = true;
            console.error(`[codebuddy] server close failed: ${error.message || error}`);
          }
          resolveClose();
        });
      });

      const closeService = service.close || service.shutdown || service.dispose;
      if (typeof closeService === 'function') {
        await closeService.call(service);
      }
    } catch (error) {
      failed = true;
      console.error(`[codebuddy] shutdown failed: ${error?.message || error}`);
    } finally {
      clearTimeout(forceExit);
    }

    process.exit(failed ? 1 : 0);
  };

  process.once('SIGINT', () => {
    shutdown('SIGINT').catch(error => {
      console.error(`[codebuddy] shutdown failed: ${error?.message || error}`);
      process.exit(1);
    });
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM').catch(error => {
      console.error(`[codebuddy] shutdown failed: ${error?.message || error}`);
      process.exit(1);
    });
  });
}

if (isDirectRun()) {
  startCodebuddySidecar().catch(error => {
    console.error(`[codebuddy] failed to start: ${error?.message || error}`);
    process.exitCode = 1;
  });
}
