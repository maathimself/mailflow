import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { getGtdMetadata, subscribeGtdMetadata, getGtdMetadataClock, subscribeGtdMetadataClock } from './metadataStore.js';
import { buildDelegationPill, DELEGATED_PILL } from './indicators.js';

// "Casey Lee · 3d": who a thread was delegated to, with the days since it was delegated. Renders
// nothing for a thread delegated without a person. size="header" is the reading pane's chip size.
export default function DelegatePill({ message, size = 'row' }) {
  const { t } = useTranslation();
  const metadata = useSyncExternalStore(subscribeGtdMetadata, () => getGtdMetadata(message.id), () => null);
  const now = useSyncExternalStore(subscribeGtdMetadataClock, getGtdMetadataClock);
  const pill = buildDelegationPill(metadata, now);
  if (!pill) return null;
  const header = size === 'header';
  return (
    <span
      title={pill.email || pill.label}
      aria-label={t('gtd.delegate.pillAria', { name: pill.label })}
      style={{
        display: 'inline-flex', alignItems: 'center', maxWidth: 150, flexShrink: 0,
        padding: header ? '2px 6px' : '0 6px', borderRadius: 7, fontSize: header ? 11 : 10, fontWeight: 600,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        ...DELEGATED_PILL,
      }}
    >
      {pill.label}{pill.days == null ? '' : ` · ${pill.days}d`}
    </span>
  );
}
