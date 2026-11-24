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
  const cspActive = cspContent.includes("default-src 'self'") && !/https?:/i.test(cspContent);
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
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    return Boolean(reg);
  } catch {
    return false;
  }
}
