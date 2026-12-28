export interface LocalOnlyStatus {
  online: boolean;
  swActive: boolean;
  cspActive: boolean;
  sharedGithubIoOrigin: boolean;
  origin: string;
}

export function detectLocalOnlyStatus(): LocalOnlyStatus {
  const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
  if (!isBrowser) {
    return {
      online: false,
      swActive: false,
      cspActive: true,
      sharedGithubIoOrigin: false,
      origin: 'node://test',
    };
  }
  const cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const cspContent = cspMeta?.getAttribute('content') ?? '';
  const allowedHfHosts = new Set([
    'https://huggingface.co',
    'https://*.hf.co',
    'https://cdn-lfs.huggingface.co',
    'https://cdn-lfs-us-1.hf.co',
    'https://cdn-lfs-eu-1.hf.co',
  ]);
  const directives = cspContent.split(';').map((d) => d.trim()).filter(Boolean);
  const onlyAllowedExternal = directives.every((dir) => {
    const [name, ...vals] = dir.split(/\s+/);
    return vals.every((tok) => !/^https?:/i.test(tok) || (name.toLowerCase() === 'connect-src' && allowedHfHosts.has(tok.toLowerCase())));
  });
  const cspActive = cspContent.includes("default-src 'self'") && onlyAllowedExternal;
  const host = window.location.hostname.toLowerCase();
  const sharedGithubIoOrigin = host.endsWith('.github.io');

  return {
    online: navigator.onLine,
    swActive: Boolean(navigator.serviceWorker?.controller),
    cspActive,
    sharedGithubIoOrigin,
    origin: window.location.origin,
  };
}

export async function registerOfflineServiceWorker(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return false;
  }

  // Never run the offline cache worker against Vite's unbundled dev server (`npm run dev`),
  // and self-heal any previously registered dev-origin service worker + caches automatically.
  if (import.meta.env.DEV) {
    try {
      const hadController = Boolean(navigator.serviceWorker.controller);
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if (hadController && typeof sessionStorage !== 'undefined') {
        const reloadKey = 'letax_dev_sw_purged';
        if (!sessionStorage.getItem(reloadKey)) {
          sessionStorage.setItem(reloadKey, '1');
          window.location.reload();
        }
      } else if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('letax_dev_sw_purged');
      }
    } catch {
      // Ignore cleanup errors in restricted browser contexts
    }
    return false;
  }

  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    return Boolean(reg);
  } catch {
    return false;
  }
}
