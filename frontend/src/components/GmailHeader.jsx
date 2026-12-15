import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import LogoMark from './LogoMark.jsx';

// The Gmail layout's top bar: the sidebar toggle and MailFlow's mark over the sidebar column,
// the message list's own search moved into the middle (SearchPlacement), and Settings.
export default function GmailHeader({ searchRef }) {
  const { t } = useTranslation();
  const toggleSidebar = useStore(s => s.toggleSidebar);
  const setAdminTab = useStore(s => s.setAdminTab);
  const setShowAdmin = useStore(s => s.setShowAdmin);
  return <header className="gmail-header">
    <div className="gmail-header-brand">
      <button type="button" className="gmail-menu-button" aria-label={t('sidebar.toggleSidebar')} title={t('sidebar.toggleSidebar')} onClick={toggleSidebar}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
      </button>
      <span className="gmail-logo"><LogoMark size={28} /><span>MailFlow</span></span>
    </div>
    <div className="gmail-search-slot" ref={searchRef} />
    <button type="button" className="gmail-header-control" title={t('sidebar.settings')} aria-label={t('sidebar.settings')}
      onClick={() => { setAdminTab('appearance'); setShowAdmin(true); }}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />
      </svg>
    </button>
  </header>;
}
