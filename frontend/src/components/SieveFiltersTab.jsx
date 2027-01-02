import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import ConfirmOverlay from './ConfirmOverlay.jsx';

// Settings → Rules → Server filters (#374): the Sieve scripts an account's mail server runs on
// delivery, read and edited over ManageSieve. The server checks every script before storing it,
// so this page only shows what the server says; it does not parse Sieve itself.

const NEW_SCRIPT = 'require ["fileinto"];\n\n# Example: file mail from a mailing list into a folder.\n# if header :contains "list-id" "lists.example.org" {\n#   fileinto "Lists";\n# }\n';

// The reasons the server gives (routes/sieve.js) → what to tell the user. Literal keys, so the
// i18n test sees them.
const REASON_KEYS = {
  oauth: 'sieve.reason.oauth',
  not_imap: 'sieve.reason.notImap',
  no_password: 'sieve.reason.noPassword',
  host: 'sieve.reason.host',
  port: 'sieve.reason.port',
  connect: 'sieve.reason.connect',
  timeout: 'sieve.reason.timeout',
  tls: 'sieve.reason.tls',
  no_tls: 'sieve.reason.noTls',
  auth: 'sieve.reason.auth',
  no_plain: 'sieve.reason.noPlain',
  protocol: 'sieve.reason.protocol',
};
// Unavailable for good: no connection setting can change it.
const FIXED_REASONS = new Set(['oauth', 'not_imap', 'no_password']);

const inputStyle = {
  padding: '8px 10px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--bg-primary)',
  color: 'var(--text-primary)', fontSize: 13, outline: 'none', boxSizing: 'border-box',
};
const button = (kind = 'plain', disabled = false) => ({
  padding: '6px 12px', borderRadius: 7, fontSize: 12.5, cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.55 : 1, flexShrink: 0,
  ...(kind === 'primary'
    ? { background: 'var(--accent)', color: 'var(--accent-text)', border: 'none', fontWeight: 600 }
    : kind === 'danger'
      ? { background: 'none', color: 'var(--red)', border: '1px solid var(--red)' }
      : { background: 'var(--bg-tertiary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }),
});
const notice = (tone) => ({
  padding: '9px 11px', borderRadius: 7, fontSize: 12.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  ...(tone === 'error'
    ? { background: 'rgba(248,113,113,0.1)', border: '1px solid rgba(248,113,113,0.3)', color: 'var(--red)' }
    : tone === 'warn'
      ? { background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.35)', color: 'var(--text-primary)' }
      : { background: 'rgba(74,222,128,0.1)', border: '1px solid rgba(74,222,128,0.3)', color: 'var(--text-primary)' }),
});

function ConnectionSettings({ accountId, settings, onSaved }) {
  const { t } = useTranslation();
  const [host, setHost] = useState(settings?.host || '');
  const [port, setPort] = useState(settings?.port ? String(settings.port) : '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  // Another server would receive the mailbox password, so it is entered again for one.
  const named = host.trim().toLowerCase();
  const asksPassword = !!named && ![settings?.host, settings?.defaultHost].some(h => (h || '').trim().toLowerCase() === named);
  useEffect(() => {
    setHost(settings?.host || '');
    setPort(settings?.port ? String(settings.port) : '');
  }, [settings?.host, settings?.port]);

  const save = async (nextHost, nextPort) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.sieve.saveSettings(accountId, nextHost, nextPort, nextHost && asksPassword ? password : '');
      setPassword('');
      setHost(res.settings.host || '');
      setPort(res.settings.port ? String(res.settings.port) : '');
      setMessage({ tone: 'ok', text: t('sieve.connectionSaved') });
      onSaved();
    } catch (err) {
      setMessage({ tone: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="sieve-connection" style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-subtle)' }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 4 }}>{t('sieve.connection')}</div>
      <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: '0 0 10px' }}>{t('sieve.connectionHelp')}</p>
      <form
        onSubmit={e => { e.preventDefault(); save(host.trim(), port.trim()); }}
        style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}
      >
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)', flex: '1 1 220px' }}>
          {t('sieve.host')}
          <input style={{ ...inputStyle, width: '100%' }} value={host} onChange={e => setHost(e.target.value)}
            placeholder={settings?.defaultHost || ''} autoComplete="off" spellCheck={false} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)', width: 100 }}>
          {t('sieve.port')}
          <input style={{ ...inputStyle, width: '100%' }} value={port} onChange={e => setPort(e.target.value.replace(/\D/g, ''))}
            placeholder={String(settings?.defaultPort || 4190)} inputMode="numeric" autoComplete="off" />
        </label>
        {asksPassword && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)', flex: '1 1 220px' }}>
            {t('sieve.mailboxPassword')}
            <input type="password" required style={{ ...inputStyle, width: '100%' }} value={password} onChange={e => setPassword(e.target.value)} autoComplete="off" />
          </label>
        )}
        <button type="submit" disabled={busy} style={button('primary', busy)}>{busy ? t('common.saving') : t('sieve.saveConnection')}</button>
        {(settings?.host || settings?.port) ? (
          <button type="button" disabled={busy} onClick={() => save('', '')} style={button('plain', busy)}>{t('sieve.useDefault')}</button>
        ) : null}
      </form>
      {message ? <div role="status" style={{ ...notice(message.tone), marginTop: 10 }}>{message.text}</div> : null}
    </div>
  );
}

// The editor for one script. name is null for a new one.
function ScriptEditor({ accountId, script, existingNames, onDone }) {
  const { t } = useTranslation();
  const isNew = !script;
  const [name, setName] = useState(isNew ? '' : script.name);
  const [content, setContent] = useState(isNew ? NEW_SCRIPT : null);
  const [loaded, setLoaded] = useState(isNew ? NEW_SCRIPT : null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState(null); // { tone, title, text }
  const [confirm, setConfirm] = useState(null);

  // Set when a new script was just saved and stays open: its text is already here, so it is not
  // fetched again (which could overwrite typing).
  const skipLoad = useRef(false);
  useEffect(() => {
    if (isNew) return undefined;
    if (skipLoad.current) { skipLoad.current = false; return undefined; }
    let live = true;
    api.sieve.getScript(accountId, script.name)
      .then(res => { if (live) { setContent(res.content); setLoaded(res.content); } })
      .catch(err => { if (live) setLoadError(err.message); });
    return () => { live = false; };
  }, [accountId, isNew, script?.name]);

  const dirty = content !== null && (content !== loaded || (isNew && name.trim() !== ''));
  const nameTaken = isNew && existingNames.includes(name.trim());

  const check = async () => {
    setBusy('check');
    setResult(null);
    try {
      const res = await api.sieve.check(accountId, content);
      if (res.ok === null) setResult({ tone: 'warn', text: t('sieve.checkUnsupported') });
      else if (res.ok && res.warnings) setResult({ tone: 'warn', title: t('sieve.warnings'), text: res.warnings });
      else if (res.ok) setResult({ tone: 'ok', text: t('sieve.checkOk') });
      else setResult({ tone: 'error', title: t('sieve.serverError'), text: res.message });
    } catch (err) {
      setResult({ tone: 'error', text: err.message });
    } finally {
      setBusy('');
    }
  };

  const save = async (activate) => {
    const finalName = isNew ? name.trim() : script.name;
    setBusy(activate ? 'activate' : 'save');
    setResult(null);
    try {
      const res = await api.sieve.saveScript(accountId, finalName, content, activate);
      setLoaded(content);
      if (res.activateError) {
        // Stored, but the server would not make it the active script.
        setResult({ tone: 'warn', title: t('sieve.savedNotActivated'), text: [res.activateError, res.warnings].filter(Boolean).join('\n') });
        skipLoad.current = true;
        onDone(res.scripts, { stay: true, name: finalName });
      } else if (res.warnings) {
        setResult({ tone: 'warn', title: t('sieve.savedWithWarnings'), text: res.warnings });
        skipLoad.current = true;
        onDone(res.scripts, { stay: true, name: finalName });
      } else {
        onDone(res.scripts, { saved: finalName });
      }
    } catch (err) {
      setResult({ tone: 'error', title: err.status === 422 ? t('sieve.serverError') : undefined, text: err.message });
    } finally {
      setBusy('');
    }
  };

  const cancel = () => {
    if (!dirty) { onDone(null); return; }
    setConfirm({
      title: t('sieve.discardTitle'),
      message: t('sieve.discardMessage'),
      confirmLabel: t('sieve.discard'),
      onConfirm: () => onDone(null),
    });
  };

  const onKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      if (!busy && content !== null && (!isNew || (name.trim() && !nameTaken))) save(false);
    }
  };

  const canSave = !busy && content !== null && (!isNew || (name.trim() !== '' && !nameTaken));
  return (
    <div data-testid="sieve-editor" onKeyDown={onKeyDown}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        {isNew ? (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)', flex: '1 1 240px' }}>
            {t('sieve.nameLabel')}
            <input style={{ ...inputStyle, width: '100%' }} value={name} onChange={e => setName(e.target.value)}
              placeholder={t('sieve.namePlaceholder')} maxLength={128} autoFocus spellCheck={false} />
          </label>
        ) : (
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>
            {script.name}
            {script.active ? <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: 'var(--accent)' }}>{t('sieve.active')}</span> : null}
          </div>
        )}
      </div>
      {nameTaken ? <div style={{ ...notice('error'), marginBottom: 10 }}>{t('sieve.nameTaken')}</div> : null}
      {loadError ? (
        <div style={{ ...notice('error'), marginBottom: 10 }}>{t('sieve.loadFailed', { message: loadError })}</div>
      ) : content === null ? (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '20px 0' }}>{t('sieve.loadingScript')}</div>
      ) : (
        <textarea
          aria-label={t('sieve.scriptLabel')}
          value={content}
          onChange={e => setContent(e.target.value)}
          readOnly={busy === 'save' || busy === 'activate'}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          rows={18}
          style={{
            ...inputStyle, width: '100%', resize: 'vertical', minHeight: 220, lineHeight: 1.5,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12.5, tabSize: 2, whiteSpace: 'pre',
          }}
        />
      )}
      {result ? (
        <div role="status" style={{ ...notice(result.tone), marginTop: 10 }}>
          {result.title ? <div style={{ fontWeight: 600, marginBottom: 2 }}>{result.title}</div> : null}
          {result.text}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => save(false)} disabled={!canSave} style={button('primary', !canSave)}>
          {busy === 'save' ? t('common.saving') : t('common.save')}
        </button>
        {(isNew || !script.active) ? (
          <button type="button" onClick={() => save(true)} disabled={!canSave} style={button('plain', !canSave)}>
            {busy === 'activate' ? t('common.saving') : t('sieve.saveActivate')}
          </button>
        ) : null}
        <button type="button" onClick={check} disabled={!!busy || content === null} style={button('plain', !!busy || content === null)}>
          {busy === 'check' ? t('sieve.checking') : t('sieve.check')}
        </button>
        <button type="button" onClick={cancel} disabled={!!busy} style={{ ...button('plain', !!busy), marginLeft: 'auto' }}>
          {dirty ? t('common.cancel') : t('common.back')}
        </button>
      </div>
      <ConfirmOverlay dialog={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}

function ScriptRow({ script, busy, onEdit, onToggle, onRename, onDelete }) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(script.name);
  const submitRename = (e) => {
    e.preventDefault();
    const next = newName.trim();
    if (!next || next === script.name) { setRenaming(false); return; }
    onRename(next).then(ok => { if (ok) setRenaming(false); });
  };
  return (
    <div data-testid="sieve-script" style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', flexWrap: 'wrap',
      border: '1px solid var(--border-subtle)', borderRadius: 8, background: 'var(--bg-secondary)',
    }}>
      {renaming ? (
        <form onSubmit={submitRename} style={{ display: 'flex', gap: 6, flex: '1 1 240px', minWidth: 0 }}>
          <input style={{ ...inputStyle, flex: 1, minWidth: 0 }} value={newName} onChange={e => setNewName(e.target.value)}
            aria-label={t('sieve.nameLabel')} maxLength={128} autoFocus spellCheck={false}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setRenaming(false); setNewName(script.name); } }} />
          <button type="submit" disabled={busy} style={button('primary', busy)}>{t('common.save')}</button>
          <button type="button" onClick={() => { setRenaming(false); setNewName(script.name); }} style={button('plain')}>{t('common.cancel')}</button>
        </form>
      ) : (
        <>
          <button type="button" onClick={onEdit} style={{
            flex: '1 1 160px', minWidth: 0, textAlign: 'left', background: 'none', border: 'none', padding: 0, cursor: 'pointer',
            fontSize: 13.5, fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere',
          }}>
            {script.name}
            {script.active ? (
              <span style={{
                marginLeft: 8, fontSize: 11, fontWeight: 600, color: 'var(--accent)', border: '1px solid var(--accent)',
                borderRadius: 999, padding: '1px 7px', verticalAlign: 'middle',
              }}>{t('sieve.active')}</span>
            ) : null}
          </button>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" onClick={onEdit} disabled={busy} style={button('plain', busy)}>{t('common.edit')}</button>
            <button type="button" onClick={onToggle} disabled={busy} style={button('plain', busy)}>
              {script.active ? t('sieve.deactivate') : t('sieve.activate')}
            </button>
            <button type="button" onClick={() => setRenaming(true)} disabled={busy} style={button('plain', busy)}>{t('sieve.rename')}</button>
            <button type="button" onClick={onDelete} disabled={busy || script.active}
              title={script.active ? t('sieve.deleteActiveHint') : undefined}
              style={button('danger', busy || script.active)}>{t('common.delete')}</button>
          </div>
        </>
      )}
    </div>
  );
}

export default function SieveFiltersTab() {
  const { t } = useTranslation();
  const { accounts } = useStore();
  const [accountId, setAccountId] = useState(() => (accounts.find(a => !a.oauth_provider) || accounts[0])?.id || '');
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(null); // null | { script } (script null = new)
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const requestRef = useRef(0);

  useEffect(() => {
    if (!accountId && accounts.length) setAccountId((accounts.find(a => !a.oauth_provider) || accounts[0]).id);
  }, [accountId, accounts]);

  // The account on screen, for answers that arrive after the user switched to another one.
  const accountRef = useRef(accountId);
  useEffect(() => { accountRef.current = accountId; }, [accountId]);
  const editSeq = useRef(0);

  const load = useCallback(async () => {
    if (!accountId) return;
    const req = ++requestRef.current;
    setLoading(true);
    try {
      const res = await api.sieve.status(accountId);
      if (req === requestRef.current) setStatus(res);
    } catch (err) {
      if (req === requestRef.current) setStatus({ available: false, reason: 'request', message: err.message, settings: null });
    } finally {
      if (req === requestRef.current) setLoading(false);
    }
  }, [accountId]);

  useEffect(() => { setStatus(null); setEditing(null); setMessage(null); load(); }, [load]);

  const setScripts = (scripts) => setStatus(prev => (prev ? { ...prev, scripts } : prev));

  const act = async (fn) => {
    const forAccount = accountId;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fn();
      if (res?.scripts && accountRef.current === forAccount) setScripts(res.scripts);
      return true;
    } catch (err) {
      if (accountRef.current === forAccount) {
        setMessage({ tone: 'error', text: err.message });
        // A failed step may still have changed something on the server: show what is there now.
        refreshScripts(forAccount);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  const refreshScripts = (forAccount) => api.sieve.status(forAccount)
    .then(res => { if (res.available && accountRef.current === forAccount) setScripts(res.scripts); })
    .catch(() => { /* the error already on screen is the one that matters */ });

  if (!accounts.length) {
    return <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>{t('sieve.noAccounts')}</p>;
  }

  const account = accounts.find(a => a.id === accountId);
  const scripts = status?.scripts || [];
  const reasonText = status && !status.available
    ? (REASON_KEYS[status.reason] ? t(REASON_KEYS[status.reason]) : status.message)
    : '';

  return (
    <div>
      <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0, marginBottom: 16, lineHeight: 1.5 }}>
        {t('sieve.description')}
      </p>
      {accounts.length > 1 ? (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
          {t('sieve.account')}
          <select value={accountId} onChange={e => setAccountId(e.target.value)} disabled={!!editing || busy || !!confirm}
            style={{ ...inputStyle, flex: '0 1 340px', minWidth: 0 }}>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.name ? `${a.name} (${a.email_address})` : a.email_address}</option>)}
          </select>
        </label>
      ) : null}

      {editing ? (
        <ScriptEditor
          key={`${accountId}:${editing.id}`}
          accountId={accountId}
          script={editing.script}
          existingNames={scripts.map(s => s.name)}
          onDone={(nextScripts, opts = {}) => {
            if (nextScripts) setScripts(nextScripts);
            if (opts.stay) {
              // Same editor (same key): a new script that was saved stays open with its message.
              setEditing(prev => ({ ...prev, script: (nextScripts || []).find(s => s.name === opts.name) || { name: opts.name, active: false } }));
              return;
            }
            setEditing(null);
            if (opts.saved) setMessage({ tone: 'ok', text: t('sieve.saved', { name: opts.saved }) });
          }}
        />
      ) : !status || (loading && !status.available) ? (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '12px 0' }}>{t('sieve.connecting')}</div>
      ) : !status.available ? (
        <div>
          <div data-testid="sieve-unavailable" style={notice('warn')}>
            <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('sieve.unavailableTitle')}</div>
            {reasonText}
            {status.detail ? <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>{status.detail}</div> : null}
          </div>
          {!FIXED_REASONS.has(status.reason) ? (
            <>
              <button type="button" onClick={load} disabled={loading} style={{ ...button('plain', loading), marginTop: 10 }}>
                {loading ? t('sieve.connecting') : t('common.retry')}
              </button>
              {status.settings && account ? <ConnectionSettings accountId={accountId} settings={status.settings} onSaved={load} /> : null}
            </>
          ) : null}
        </div>
      ) : (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', flex: '1 1 200px' }}>
              {status.capabilities?.implementation ? t('sieve.server', { name: status.capabilities.implementation }) : null}
              <div>{t('sieve.activeOnly')}</div>
            </div>
            <button type="button" onClick={() => { setMessage(null); setEditing({ script: null, id: ++editSeq.current }); }} disabled={busy} style={button('primary', busy)}>
              {t('sieve.newScript')}
            </button>
          </div>
          {message ? <div role="status" style={{ ...notice(message.tone), marginBottom: 10 }}>{message.text}</div> : null}
          {scripts.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '14px 0' }}>{t('sieve.none')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {scripts.map(s => (
                <ScriptRow
                  key={s.name}
                  script={s}
                  busy={busy}
                  onEdit={() => { setMessage(null); setEditing({ script: s, id: ++editSeq.current }); }}
                  onToggle={() => act(() => api.sieve.setActive(accountId, s.active ? null : s.name))}
                  onRename={(to) => (scripts.some(o => o.name === to)
                    ? Promise.resolve(setMessage({ tone: 'error', text: t('sieve.nameTaken') })).then(() => false)
                    : act(() => api.sieve.rename(accountId, s.name, to)))}
                  onDelete={() => setConfirm({
                    title: t('sieve.deleteTitle', { name: s.name }),
                    message: t('sieve.deleteMessage'),
                    onConfirm: async () => {
                      const forAccount = accountId;
                      const res = await api.sieve.remove(forAccount, s.name);
                      if (accountRef.current === forAccount) setScripts(res.scripts);
                    },
                  })}
                />
              ))}
            </div>
          )}
          <details style={{ marginTop: 18 }}>
            <summary style={{ fontSize: 12.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>{t('sieve.connection')}</summary>
            <ConnectionSettings accountId={accountId} settings={status.settings} onSaved={load} />
          </details>
        </div>
      )}
      <ConfirmOverlay dialog={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}
