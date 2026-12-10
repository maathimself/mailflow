import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import AttachmentViewer from './AttachmentViewer.jsx';
import { classifyAttachmentRisk } from '../utils/attachmentRisk.js';
import { previewKind } from '../utils/attachmentPreview.js';
import { fileIcon, formatBytes } from '../utils/attachmentUi.jsx';
import { saveBlob, saveUrl, savesNatively } from '../utils/saveFile.js';
import { useStore } from '../store/index.js';

// riskArmed value for the "Download all" link. A Symbol, so no attachment part can ever equal it.
const DOWNLOAD_ALL = Symbol('download-all');

// A long list starts collapsed (#653): more than COLLAPSE_ABOVE files show the first SHOWN_COLLAPSED,
// plus every risky one wherever it is in the list, so a dangerous file is never behind the toggle.
// Below that, hiding one or two files would save nothing.
export const COLLAPSE_ABOVE = 6;
export const SHOWN_COLLAPSED = 4;
const isRisky = att => ['block', 'warn'].includes(classifyAttachmentRisk(att.filename, att.type).level);
export function collapsedAttachments(list) {
  return list.filter((att, i) => i < SHOWN_COLLAPSED || isRisky(att));
}

// The attachments strip: `messageId` + `attachments` (the array the GET
// /api/mail/messages/:id response carries). One component for every view that shows a
// fetched message body — the reading pane (MessagePane) and the conversation-view card,
// which fetched the same response but dropped the files entirely (#634). Same chips, risk
// arming, "Download all" and in-app preview everywhere; state is self-contained, and the
// caller keys it by message id so navigating away resets a half-confirmed download.
// `style` lands on the root when the surrounding layout owes the strip a margin of its own
// (the reading pane's wrapper keeps its own spacing; the card adds the top margin).
export default function AttachmentStrip({ messageId, attachments, style }) {
  const { t } = useTranslation();
  const [riskArmed, setRiskArmed] = useState(null);
  const [downloadingPart, setDownloadingPart] = useState(null);
  const [viewerStart, setViewerStart] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const addNotification = useStore(state => state.addNotification);

  const list = attachments || [];
  const previewable = list.filter(att => previewKind(att));
  // "Download all" hands over every file at once, so it asks first whenever one of them would. While
  // it does, the link has no href, so a right-click "Save link as", a middle click or a long press has
  // nothing to fetch; the confirming click starts the download itself.
  const anyRiskyAttachment = list.some(isRisky);
  const collapsible = list.length > COLLAPSE_ABOVE;
  const shown = collapsible && !expanded ? collapsedAttachments(list) : list;
  const downloadAllArmed = riskArmed === DOWNLOAD_ALL;
  const downloadAllUrl = `/api/mail/messages/${messageId}/attachments.zip`;
  // A download, not navigation: an error body (413 over the size cap, 404, an expired session)
  // must fail in the downloads panel, not replace the app. The Android app has no downloads panel
  // and ignores download links, so there saveUrl fetches the file and hands it over (#857).
  const startDownloadAll = () => saveUrl(downloadAllUrl, { fallbackName: 'attachments.zip' });
  const confirmDownloadAll = () => {
    if (!downloadAllArmed) { setRiskArmed(DOWNLOAD_ALL); return; }
    setRiskArmed(null);
    startDownloadAll();
  };
  // With nothing to confirm, a plain link in a browser (so a long press or "Save link as" works);
  // in the app, a button that saves through it.
  const downloadAllProps = anyRiskyAttachment || savesNatively() ? {
    role: 'button',
    tabIndex: 0,
    onClick: anyRiskyAttachment ? confirmDownloadAll : startDownloadAll,
    onKeyDown: e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      (anyRiskyAttachment ? confirmDownloadAll : startDownloadAll)();
    },
  } : { href: downloadAllUrl, download: true };

  const handleDownload = async (part, filename) => {
    setDownloadingPart(part);
    try {
      const res = await fetch(`/api/mail/messages/${messageId}/attachments/${encodeURIComponent(part)}`, {
        credentials: 'include'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await saveBlob(await res.blob(), filename);
    } catch (err) {
      console.error('Download error:', err);
      addNotification({ type: 'error', title: t('downloads.failed'), body: err?.message || '' });
    } finally {
      setDownloadingPart(null);
    }
  };

  if (!list.length) return null;

  return (
    <div style={style}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontWeight: 500 }}>
          {t('message.attachment', { count: list.length })}
        </div>
        {list.length > 1 && (
          <a
            {...downloadAllProps}
            style={{
              fontSize: 12, color: downloadAllArmed ? 'var(--red)' : 'var(--accent)', textDecoration: 'none',
              display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer',
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            {downloadAllArmed
              ? t('message.attachmentRisk.armed', { label: t('message.downloadAll') })
              : t('message.downloadAll')}
          </a>
        )}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {shown.map(att => {
          const risk = classifyAttachmentRisk(att.filename, att.type);
          const risky = risk.level === 'block' || risk.level === 'warn';
          const riskColor = risk.level === 'block' ? 'var(--red)' : risk.level === 'warn' ? 'var(--amber)' : 'var(--text-tertiary)';
          const armed = riskArmed === att.part;
          const canPreview = previewable.includes(att);
          const riskText = risk.level === 'ok' ? '' : risk.doubleExt
            ? t('message.attachmentRisk.doubleExt', { ext: risk.doubleExt })
            : t(`message.attachmentRisk.${risk.level}`, { ext: risk.ext });
          return (
          <button
            key={list.indexOf(att)}
            title={canPreview ? t('message.preview.open') : undefined}
            onClick={() => {
              if (risky && !armed) { setRiskArmed(att.part); return; }
              setRiskArmed(null);
              if (canPreview) { setViewerStart(previewable.indexOf(att)); return; }
              handleDownload(att.part, att.filename);
            }}
            disabled={downloadingPart === att.part}
            style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '8px 12px', borderRadius: 8,
              background: 'var(--bg-secondary)',
              border: `1px solid ${risky ? riskColor : 'var(--border)'}`,
              cursor: downloadingPart === att.part ? 'wait' : 'pointer',
              color: 'var(--text-primary)',
              transition: 'background 0.1s',
              maxWidth: 240,
            }}
            onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
            onMouseLeave={e => e.currentTarget.style.background = 'var(--bg-secondary)'}
          >
            <span style={{ display: 'flex', flexShrink: 0, color: 'var(--text-secondary)' }}>{fileIcon(att.type)}</span>
            <div style={{ minWidth: 0, textAlign: 'left' }}>
              <div style={{
                fontSize: 12, fontWeight: 500,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {att.filename}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                {downloadingPart === att.part ? t('message.downloading') : formatBytes(att.size)}
              </div>
              {risk.level !== 'ok' && (
                <div style={{ fontSize: 11, color: riskColor, fontWeight: risk.level === 'block' ? 600 : 400, whiteSpace: 'normal' }}>
                  {armed ? t('message.attachmentRisk.armed', { label: riskText }) : riskText}
                </div>
              )}
            </div>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="var(--text-tertiary)" strokeWidth="2" style={{ flexShrink: 0 }}>
              {canPreview ? (
                <>
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                  <circle cx="12" cy="12" r="3"/>
                </>
              ) : (
                <>
                  <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/>
                  <polyline points="7 10 12 15 17 10"/>
                  <line x1="12" y1="15" x2="12" y2="3"/>
                </>
              )}
            </svg>
          </button>
          );
        })}
        {collapsible && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(open => !open)}
            style={{
              padding: '8px 12px', borderRadius: 8, background: 'transparent',
              border: '1px dashed var(--border)', color: 'var(--accent)', fontSize: 12, cursor: 'pointer',
            }}
          >
            {expanded ? t('message.attachmentsShowLess') : t('message.attachmentsShowAll', { count: list.length })}
          </button>
        )}
      </div>
      {viewerStart !== null && previewable.length > 0 && (
        <AttachmentViewer
          key={`${messageId}:${viewerStart}`}
          messageId={messageId}
          attachments={previewable}
          startIndex={viewerStart}
          onClose={() => setViewerStart(null)}
          onDownloadFallback={att => handleDownload(att.part, att.filename)}
        />
      )}
    </div>
  );
}
