import { Suspense, lazy, type ComponentType } from 'react';
import { readStoredLocale } from './utils/useDocumentMetadata';

function createLazyApp() {
  return lazy(async (): Promise<{ default: ComponentType }> => {
    try {
      const [mod] = await Promise.all([
        import('./App'),
        import('./i18n/messages').then((i18n) => i18n.ensureCoreLocaleMessages(readStoredLocale())),
      ]);
      return { default: mod.App };
    } catch (error) {
      LazyApp = createLazyApp();
      throw error;
    }
  });
}

let LazyApp = createLazyApp();

export function AppEntry() {
  const CurrentLazyApp = LazyApp;
  return (
    <Suspense fallback={null}>
      <CurrentLazyApp />
    </Suspense>
  );
}
