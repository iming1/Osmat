import { Suspense, lazy } from 'react';
import './styles/platform-gateway.css';
import { BootSkeleton, PlatformGatewayShell } from './components/PlatformGatewayShell';
import { readStoredLocale } from './utils/useDocumentMetadata';

let appChunkPromise: Promise<{ default: typeof import('./App').App }> | null = null;

export function preloadGatewayApp(): Promise<{ default: typeof import('./App').App }> {
  if (!appChunkPromise) {
    appChunkPromise = Promise.all([
      import('./App'),
      import('./i18n/messages').then((i18n) => i18n.ensureCoreLocaleMessages(readStoredLocale())),
    ])
      .then(([mod]) => ({ default: mod.App }))
      .catch((err) => {
        appChunkPromise = null;
        throw err;
      });
  }
  return appChunkPromise;
}

const LazyApp = lazy(preloadGatewayApp);

export function AppEntry() {
  return (
    <PlatformGatewayShell onBootPreload={preloadGatewayApp}>
      <Suspense fallback={<BootSkeleton locale={readStoredLocale()} />}>
        <LazyApp />
      </Suspense>
    </PlatformGatewayShell>
  );
}
