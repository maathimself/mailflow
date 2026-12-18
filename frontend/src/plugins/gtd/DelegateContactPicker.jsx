import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../utils/api.js';
import { pickerKeyDown } from '../../utils/pickerKeys.js';
import { trapTab } from '../../components/SendLater.jsx';
import { contactSnapshot } from './delegation.js';

// One row per person: rows with no name or email are dropped, and a later row with an email an
// earlier one has (a CardDAV person also written to has two rows) is dropped too.
function contactRows(contacts) {
  const seen = new Set();
  const rows = [];
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    const snapshot = contactSnapshot(contact);
    const email = snapshot?.email?.toLowerCase();
    if (!snapshot || (email && seen.has(email))) continue;
    if (email) seen.add(email);
    rows.push(snapshot);
  }
  return rows;
}

const field = {
  padding: '9px 11px', border: '1px solid var(--border)', borderRadius: 7,
  background: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: 13,
};
const button = {
  padding: '7px 11px', border: '1px solid var(--border)', borderRadius: 7,
  background: 'var(--bg-tertiary)', color: 'var(--text-primary)', fontSize: 13, cursor: 'pointer',
};
const status = {
  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10,
  minHeight: 180, padding: 12, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13,
};

// The dialog that picks who a delegation goes to. While `busy`, a request is running: controls are
// marked aria-disabled and ignore clicks instead of being disabled, because a disabled control
// drops focus to the page and then app shortcuts (e, #) would act on the message behind it.
export default function DelegateContactPicker({ total, busy, error, onSelect, onCancel }) {
  const { t } = useTranslation();
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState({ query: null, rows: [], error: null });
  const [hot, setHot] = useState(null);
  const q = query.trim();
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const opener = document.activeElement;
    inputRef.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const { contacts } = await api.getContacts({ q, limit: 30, offset: 0, source: 'carddav' });
        if (current) setLoaded({ query: q, rows: contactRows(contacts), error: null });
      } catch (err) {
        if (current) setLoaded({ query: q, rows: [], error: err?.message || tRef.current('gtd.delegate.loadFailed') });
      }
    }, q ? 200 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [q, attempt]);

  // Rows answer the query they were loaded for. Until the typed query is that one, Enter in the
  // field must find no row, or it would pick a person from an earlier query.
  const pending = loaded.query !== q;
  const title = total > 1 ? t('gtd.delegate.titleMany', { total }) : t('gtd.delegate.title');
  const guarded = fn => () => { if (!busy) fn(); };

  const onKeyDown = event => {
    trapTab(event, dialogRef.current);
    if (busy) { event.stopPropagation(); return; }
    if (event.key === 'Escape') { event.stopPropagation(); onCancel(); return; }
    pickerKeyDown(event, dialogRef.current, {
      onType: key => { setQuery(value => value + key); },
    });
  };

  const retry = () => {
    setLoaded({ query: null, rows: [], error: null });
    setAttempt(n => n + 1);
  };

  return (
    <div
      onClick={busy ? undefined : onCancel}
      style={{
        position: 'fixed', inset: 0, zIndex: 9100, display: 'flex', alignItems: 'center',
        justifyContent: 'center', padding: 20, background: 'rgba(0,0,0,0.46)',
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-busy={busy}
        tabIndex={-1}
        onClick={event => event.stopPropagation()}
        onKeyDown={onKeyDown}
        style={{
          display: 'flex', flexDirection: 'column', gap: 10, width: 'min(480px, 100%)',
          maxHeight: 'min(620px, 90vh)', boxSizing: 'border-box', padding: 18, borderRadius: 12,
          border: '1px solid var(--border)', background: 'var(--bg-secondary)',
          boxShadow: 'var(--shadow-modal)', color: 'var(--text-primary)',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 16 }}>{title}</h2>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>{t('gtd.delegate.hint')}</p>
        <input
          ref={inputRef}
          role="combobox"
          aria-label={t('gtd.delegate.search')}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="gtd-delegate-list"
          placeholder={t('gtd.delegate.search')}
          value={query}
          readOnly={busy}
          onChange={event => { if (!busy) setQuery(event.target.value); }}
          style={field}
        />
        <div
          id="gtd-delegate-list"
          role="listbox"
          style={{
            minHeight: 180, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 8,
          }}
        >
          {error && !loaded.error && (
            <div role="alert" style={{ padding: '9px 11px', fontSize: 12, color: 'var(--red)' }}>{error}</div>
          )}
          {pending && <div style={status}>{t('common.loading')}</div>}
          {!pending && loaded.error && (
            <div style={status}>
              <span>{loaded.error}</span>
              <button type="button" aria-disabled={busy} onClick={guarded(retry)} style={button}>
                {t('gtd.delegate.retry')}
              </button>
            </div>
          )}
          {!pending && !loaded.error && loaded.rows.length === 0 && (
            <div style={status}>{t('gtd.delegate.empty')}</div>
          )}
          {!pending && !loaded.error && loaded.rows.map(contact => {
            const label = contact.name || contact.email;
            return (
              <button
                key={contact.id}
                type="button"
                role="option"
                aria-selected="false"
                aria-disabled={busy}
                data-picker-row="contact"
                tabIndex={-1}
                onClick={guarded(() => onSelect(contact))}
                onMouseEnter={() => setHot(contact.id)}
                onMouseLeave={() => setHot(null)}
                onFocus={() => setHot(contact.id)}
                onBlur={() => setHot(null)}
                style={{
                  display: 'flex', flexDirection: 'column', width: '100%', padding: '9px 11px', border: 0,
                  borderBottom: '1px solid var(--border-subtle)', textAlign: 'left', cursor: 'pointer',
                  color: 'var(--text-primary)', fontSize: 13,
                  background: hot === contact.id ? 'var(--bg-hover)' : 'transparent',
                }}
              >
                <strong>{label}</strong>
                {contact.email && contact.email !== label && (
                  <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{contact.email}</span>
                )}
              </button>
            );
          })}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <button type="button" aria-disabled={busy} onClick={guarded(() => onSelect(null))} style={button}>
            {t('gtd.delegate.withoutPerson')}
          </button>
          <button type="button" aria-disabled={busy} onClick={guarded(onCancel)} style={button}>
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
