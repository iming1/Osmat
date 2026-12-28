import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import { IconArrowLeft } from './Icons';

export const DetailTitleSlot = createContext<HTMLElement | null | undefined>(undefined);

export function DetailTitle({ title, onBack }: { title: string; onBack: () => void }) {
  const slot = useContext(DetailTitleSlot);
  const { locale } = useI18n();
  if (slot !== undefined) return slot ? createPortal(<span>{title}</span>, slot) : null;
  return <div className="settings-sub-back-bar">
    <button type="button" className="remote-icon-btn" aria-label={locale === 'en' ? 'Back' : '返回'} onClick={onBack}>
      <IconArrowLeft size={18} />
    </button>
    <strong>{title}</strong>
  </div>;
}
