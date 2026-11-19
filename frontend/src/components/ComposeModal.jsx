import { useState, useRef, useEffect, useLayoutEffect, useCallback, forwardRef } from 'react';
import { flushSync } from 'react-dom';
import { createComposeSwitch } from '../utils/composeSwitch.js';
import { shouldAutosave, isAutosaveDue } from '../utils/draftAutosave.js';
import { useTranslation } from 'react-i18next';
import DOMPurify from 'dompurify';
import { sanitizeEmailForApp } from '../utils/appEmailHtml.js';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import { useMobile } from '../hooks/useMobile.js';
import { useUiScale, descale } from '../hooks/useUiScale.js';
import { descaleCss } from '../utils/uiScaleCss.js';
import { useEditor, EditorContent, useEditorState, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import { DOMSerializer } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { Selection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { TextStyle, Color as TiptapColor, FontFamily, BackgroundColor } from '@tiptap/extension-text-style';
import { TextAlign } from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { ComposerTable, ComposerTableCell, ComposerTableHeader, createTableContent } from '../utils/editorTable.js';
import TableInsertMenu from './TableInsertMenu.jsx';
import ComposerContextMenu from './ComposerContextMenu.jsx';
import ColorMenuSection, { HIGHLIGHT_COLORS } from './ColorMenuSection.jsx';
import { tableOptions, updateTableProperties } from '../utils/editorTableActions.js';
import { Superscript, Subscript, ParagraphIndent } from '../utils/editorFormatting.js';
import { TableRow } from '@tiptap/extension-table-row';
import { ComposerLink } from '../utils/editorLink.js';
import { PasteWithoutPageColors } from '../utils/editorPaste.js';
import { BlockDirection } from '../utils/editorDirection.js';
import { pasteWithoutPageColors } from '../utils/contentEditablePaste.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { resolveInitialFrom } from '../utils/defaultSender.js';
import { aiSenderNote, signatureText } from '../utils/aiSenderNote.js';
import { initialComposeFocus, isComposeSendShortcut, isSendLaterShortcut } from '../utils/composeFromMessage.js';
import { unproxyImages } from '../utils/imageProxy.js';
import { autoListsOf, openAutoRecipients, replyTypeFields, swapAccountFields } from '../utils/autoRecipients.js';
import {
  applyRecipientPaste,
  isUnfinishedMailto,
  parseRecipientList,
  readPastedRecipientText,
} from '../utils/recipientInput.js';
import { resolveSignatureEnabled } from '../utils/composeSignature.js';
import { undoWindowMs, trackHeldSend, reopenCompose, sendErrorText } from '../utils/heldSend.js';
import { openSentMessage } from '../utils/openSentMessage.js';
import { aiReplyAvailable, loadReplyConversation, buildReplyPrompt, MAX_INSTRUCTION_CHARS } from '../utils/aiReply.js';
import { frameGeometry } from '../utils/frameGeometry.js';
import { AI_MESSAGE_MAX_CHARS } from '../aiActions.js';
import { stripTags } from '../utils/stripTags.js';
import { mentionsAttachment, writtenEditorText, writtenHtmlText, writtenText } from '../utils/attachmentReminder.js';
import { aiTextToHtml } from '../utils/aiText.js';
import { browserTimeZone, checkSendAt, formatSendAt } from '../utils/scheduleTimes.js';
import {
  DUE_MARGIN_MS, SCHEDULE_UNDO_MS, UNDO_FOR, createEditHold, isScheduledEdit, needsConfirmation, newClientKey, once,
  openScheduledView, scheduleErrorText, sendNowUndoMs, undoSchedule, undoSendNow, withScheduledAttachments,
} from '../utils/scheduledCompose.js';
import { ComposeQuestion, ScheduledStrip, SendLaterIcon, SendLaterMenu, SendLaterSheet } from './SendLater.jsx';
import { PluginSlot } from '../plugins/PluginSlot.jsx';

// An image file as the composer inserts it: { src, width }. Most images are redrawn at most maxW
// pixels wide (resizeImageToDataUrl). A GIF keeps its own bytes, since redrawing keeps only its
// first frame (#885); one wider than maxW gets a width instead, which the sent mail keeps too.
// A GIF is kept as it is up to maxGifBytes: its data URL goes out with every autosave and send, and
// the template editor's body is capped at 1 MB. A larger one is redrawn like any other image,
// which keeps its first frame only.
export const MAX_EDITOR_GIF_BYTES = 3 * 1024 * 1024;

export async function prepareEditorImage(file, maxW = 800, { maxGifBytes = MAX_EDITOR_GIF_BYTES } = {}) {
  if (file?.type !== 'image/gif' || !(file.size <= maxGifBytes)) return { src: await resizeImageToDataUrl(file, maxW), width: null };
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const naturalWidth = await new Promise((resolve, reject) => {
    const img = new window.Image();
    img.onload = () => resolve(img.naturalWidth || img.width);
    img.onerror = reject;
    img.src = src;
  });
  return { src, width: naturalWidth > maxW ? maxW : null };
}

// The image node to insert for { src, width } from prepareEditorImage.
export function editorImageAttrs({ src, width }) {
  return width ? { src, width } : { src };
}

// Resize an image blob/file to max maxW pixels wide, preserving aspect ratio.
// Returns a Promise<string> of a base64 data URL.
export function resizeImageToDataUrl(file, maxW = 800) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = img.width > maxW ? maxW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.85));
    };
    img.onerror = reject;
    img.src = url;
  });
}

function ResizableImageView({ node, updateAttributes, selected }) {
  const imgRef = useRef(null);
  const { src, alt, title, width } = node.attrs;

  const onMouseDown = useCallback((e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = imgRef.current ? imgRef.current.offsetWidth : (width ?? 200);

    const onMouseMove = (ev) => {
      const newWidth = Math.max(50, Math.round(startW + ev.clientX - startX));
      if (imgRef.current) imgRef.current.style.width = `${newWidth}px`;
    };
    const onMouseUp = (ev) => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      updateAttributes({ width: Math.max(50, Math.round(startW + ev.clientX - startX)) });
    };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [width, updateAttributes]);

  return (
    <NodeViewWrapper as="span" style={{ display: 'inline-block', position: 'relative' }}>
      <img
        ref={imgRef}
        src={src}
        alt={alt || ''}
        title={title || undefined}
        draggable={false}
        style={{
          width: width ? `${width}px` : undefined,
          maxWidth: '100%',
          outline: selected ? '2px solid var(--accent)' : 'none',
        }}
      />
      {selected && (
        <span
          contentEditable={false}
          onMouseDown={onMouseDown}
          style={{
            position: 'absolute',
            right: -4,
            bottom: -4,
            width: 10,
            height: 10,
            background: 'var(--accent)',
            cursor: 'nwse-resize',
            borderRadius: 2,
            userSelect: 'none',
          }}
        />
      )}
    </NodeViewWrapper>
  );
}

const ResizableImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: el => parseInt(el.getAttribute('width') || el.style.width, 10) || null,
        renderHTML: attrs => attrs.width ? { width: String(attrs.width), style: `width: ${attrs.width}px; max-width: 100%;` } : {},
      },
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(ResizableImageView);
  },
});

export function createComposeExtensions(placeholder) {
  return [
    // Link comes from ComposerLink instead of StarterKit's bundled copy so the mark can
    // be made non-inclusive. See editorLink.js for why (#415).
    StarterKit.configure({
      link: false,
    }),
    ComposerLink,
    TextStyle,
    TiptapColor,
    FontFamily,
    BackgroundColor,
    FontSize,
    Superscript,
    Subscript,
    ParagraphIndent,
    PasteWithoutPageColors,
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    BlockDirection,
    ResizableImage.configure({ inline: true, allowBase64: true }),
    ComposerTable.configure({ resizable: false }),
    TableRow,
    ComposerTableHeader,
    ComposerTableCell,
    Placeholder.configure({ placeholder }),
  ];
}

export function createComposeEditorProps() {
  return {
    attributes: { spellcheck: 'true' },
    // A file dropped on the body is attached by the composer's drop handler, not inserted here.
    // Asked of the files, not the types: Chrome lists Files for another site's image without
    // handing the file over, and that image still goes in as before.
    handleDrop(view, event) {
      return (event.dataTransfer?.files?.length ?? 0) > 0;
    },
    handlePaste(view, event) {
      // If clipboard has HTML containing a table (e.g. from Excel), let
      // TipTap parse it natively — Excel provides both image/png and text/html;
      // without this check the image path wins and the table is lost.
      const html = event.clipboardData?.getData('text/html') ?? '';
      if (html && /<table[\s>]/i.test(html)) return false;
      const items = Array.from(event.clipboardData?.items || []);
      const imageItem = items.find(it => it.type.startsWith('image/'));
      if (!imageItem) return false;
      event.preventDefault();
      const file = imageItem.getAsFile();
      if (file) {
        prepareEditorImage(file).then(image => {
          view.dispatch(view.state.tr.replaceSelectionWith(
            view.state.schema.nodes.image.create(editorImageAttrs(image))
          ));
        }).catch(() => {});
      }
      return true;
    },
  };
}

function stripHtml(html) {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div.textContent || div.innerText || '';
}

// Normalize address arrays to comma-separated string
// Handles: plain strings, {email} objects, {name, email} objects
function normalizeTo(arr) {
  if (!arr || !arr.length) return '';
  return arr.map(t => {
    if (typeof t === 'string') return t;
    if (t && (t.email || t.name)) {
      if (t.name && t.email) {
        // Quote display names that contain characters parseChips treats as delimiters
        // (comma) or address syntax (< > "), so a name like "Lastname, FirstName" stays
        // a single recipient instead of splitting into two. Embedded quotes are stripped
        // rather than escaped so the quote-aware splitter never miscounts (backslash
        // escapes aren't handled there); a double-quote inside a display name is
        // vanishingly rare and cosmetic. The backend (parseAddress / nodemailer) parses
        // the quoted form correctly. Fixes #224.
        const name = /[",<>]/.test(t.name) ? `"${t.name.replace(/"/g, '')}"` : t.name;
        return `${name} <${t.email}>`;
      }
      return t.email || t.name;
    }
    return '';
  }).filter(Boolean).join(', ');
}

// Parse a normalizeTo string (or raw value) into an array of chips.
// Splits on commas and line breaks outside quoted strings ("...") or angle brackets (<...>),
// keeping display names like "Smith, John <j@example.com>" intact, and strips `mailto:` prefixes.
export function parseChips(val) {
  return parseRecipientList(typeof val === 'string' ? val : normalizeTo(val)).parts;
}

// What `mailto:` links still typed in the recipient fields name for Cc and Bcc (`?cc=`, `?bcc=`).
// A link committed to chips hands these to the composer at once (addCopies); this is for text
// sent or saved while still in a field.
export function pendingCopies(...inputs) {
  const cc = [];
  const bcc = [];
  for (const text of inputs) {
    const parsed = parseRecipientList(text || '');
    cc.push(...parsed.cc);
    bcc.push(...parsed.bcc);
  }
  return { cc, bcc };
}

// The bare address of a recipient chip, without case, to tell whether a field already has it.
const chipAddressKey = (chip) => {
  const text = String(chip || '');
  const open = text.lastIndexOf('<');
  const close = text.lastIndexOf('>');
  return (open >= 0 && close > open ? text.slice(open + 1, close) : text).trim().toLowerCase();
};

// `extra` added to `chips`, leaving out addresses the field already has.
export function withNewChips(chips, extra) {
  const have = new Set(chips.map(chipAddressKey));
  const added = [];
  for (const chip of extra) {
    const key = chipAddressKey(chip);
    if (!key || have.has(key)) continue;
    have.add(key);
    added.push(chip);
  }
  return added.length ? [...chips, ...added] : chips;
}

// True while the text ends inside a quoted name or <...>, where a typed comma belongs to the
// address being written ("Smith, John" <john@example.com>) rather than ending it.
export function endsInsideRecipient(str) {
  return parseRecipientList(str || '').open;
}

function resolveFrom(val) {
  if (!val) return { accountId: '', aliasId: null };
  if (val.startsWith('alias:')) {
    const parts = val.split(':');
    return { aliasId: parts[1], accountId: parts[2] };
  }
  return { accountId: val.replace('account:', ''), aliasId: null };
}

export default function ComposeModal() {
  const { t, i18n } = useTranslation();
  const { closeCompose, composeData, accounts, addNotification, plaintextEmail, composerContextMenuEnabled, setThreadMessages, setPrepareComposeSwitch, updateComposePersistedKey, undoSendSeconds } = useStore();
  const composeSession = useRef(useStore.getState().composeSession).current;
  const composeOwner = useRef(useStore.getState().user?.id).current;
  const isMobile = useMobile();
  const uiScale = useUiScale();

  const isReply = !!(composeData?.isReply || composeData?.isReplyAll);
  const isForward = !!composeData?.isForward;
  // A scheduled message opened to change it (#543, utils/scheduledCompose.js): held while it is
  // open, saved with Update, and never autosaved to Drafts.
  const scheduledEdit = isScheduledEdit(composeData) ? composeData.scheduled : null;

  // Precedence lives in resolveInitialFrom, which is unit tested. The rung that matters
  // here is the configured default sender: in the unified inbox there is no selected
  // account, so without it the composer falls through to whichever account was last sent
  // from and drifts silently (#417).
  const initialFromValue = () => composeData?.unsupportedFrom ? '' : resolveInitialFrom({
    composeData,
    selectedAccountId: useStore.getState().selectedAccountId,
    defaultSender: useStore.getState().defaultSender,
    lastUsedAccountId: localStorage.getItem('mailflow_last_from_account'),
    accounts,
  });
  const [fromValue, setFromValue] = useState(initialFromValue);
  const unsupportedSenderRef = useRef(Boolean(composeData?.unsupportedFrom));
  const chooseFrom = value => { unsupportedSenderRef.current = false; setFromValue(value); };

  // The From account's automatic Cc and Bcc (#491). The chips and their dirty baselines are both
  // seeded from this, so an untouched composer is not an edit: no autosave, no close prompt. A
  // reopened draft gets nothing, because its saved Cc and Bcc are what the user left, and neither
  // does a message reopened by undo send, whose Cc and Bcc are what it was sent with.
  const [autoInit] = useState(() => {
    // A message reopened by undo send carries on with what its composer knew when it was sent,
    // so an automatic address the user removed then stays out across From switches, as it would
    // have with that composer still open.
    if (composeData?.restored && composeData.autoRecipients) {
      return { cc: parseChips(composeData.cc), bcc: parseChips(composeData.bcc), auto: composeData.autoRecipients };
    }
    const account = accounts.find(a => a.id === resolveFrom(fromValue).accountId);
    const opened = openAutoRecipients(
      { to: parseChips(composeData?.to), cc: parseChips(composeData?.cc), bcc: parseChips(composeData?.bcc) },
      autoListsOf(composeData?.draftUid != null || composeData?.restored || scheduledEdit ? null : account),
    );
    return { ...opened, auto: { ...opened.auto, accountId: account?.id ?? null } };
  });
  const autoRef = useRef(autoInit.auto);

  const [toChips, setToChips] = useState(() => parseChips(composeData?.to));
  const [toInput, setToInput] = useState('');
  const [ccChips, setCcChips] = useState(autoInit.cc);
  const [ccInput, setCcInput] = useState('');
  const [bccChips, setBccChips] = useState(autoInit.bcc);
  const [bccInput, setBccInput] = useState('');
  const [subject, setSubject] = useState(() => composeData?.subject || '');
  const [body, setBody] = useState(() => composeData?.body || '');
  const [quotedBody, setQuotedBody] = useState(() => composeData?.quotedBody || '');
  const [quotedBodyHtml] = useState(() => composeData?.quotedBodyHtml || null);
  const [showDiscardSheet, setShowDiscardSheet] = useState(false);
  const [showEmptySubjectWarn, setShowEmptySubjectWarn] = useState(false);
  const [showForgottenAttachWarn, setShowForgottenAttachWarn] = useState(false);
  const [showCloseDialog, setShowCloseDialog] = useState(false);
  // 'close' asks what to do on closing; 'discard' (the Discard button) only confirms the delete.
  const [closeDialogMode, setCloseDialogMode] = useState('close');
  const [showAttachWarnForDraft, setShowAttachWarnForDraft] = useState(false);
  const [attachWarnDraftCloseAfter, setAttachWarnDraftCloseAfter] = useState(false);
  const [showPrioritySheet, setShowPrioritySheet] = useState(false);
  const [showCcBccMenu, setShowCcBccMenu] = useState(false);
  const [ccBccMenuPos, setCcBccMenuPos] = useState(null);
  const ccBccMenuBtnRef = useRef(null);
  const [draftUid, setDraftUid] = useState(() => composeData?.draftUid ?? null);
  const [savingDraft, setSavingDraft] = useState(false);
  // Given back with a message reopened after undo send; drafts do not carry attachments.
  const [attachments, setAttachments] = useState(() => composeData?.attachments || []);
  const [fwdAttachments, setFwdAttachments] = useState(() => composeData?.forwardedAttachments || []);
  // Send later (#543). A scheduled message keeps the stored attachments still listed here
  // (metadata only: the bytes stay on the server) and goes at scheduledAt unless changed.
  const [scheduledAttachments, setScheduledAttachments] = useState(() => scheduledEdit?.attachments || []);
  const [scheduledAt] = useState(() => scheduledEdit?.sendAt || null);
  const [sendLaterOpen, setSendLaterOpen] = useState(false);
  // Where the edit-mode menu opens: its first level, or straight at the times (Change).
  const [sendLaterView, setSendLaterView] = useState('root');
  // What scheduling asks: { kind: 'confirm', code, sendNow, retry }, 'unscheduleAttachments' or 'closeEdit'.
  const [scheduleQuestion, setScheduleQuestion] = useState(null);
  // Whether this composer holds the scheduled message it edits; Update and Unschedule need it.
  const [holdReady, setHoldReady] = useState(false);
  // What the message was before the hold (the server's statusBefore).
  const statusBeforeRef = useRef(null);
  const sendLaterBtnRef = useRef(null);
  const holdRef = useRef(null);
  // One create key per composer (the server dedupes on it), so a double click or a retry after
  // a lost response never schedules the message twice.
  const clientKeyRef = useRef(null);
  // Send, Send later and Update all pass the empty-subject and forgotten-attachment warnings; the
  // warning's "Send anyway" carries on with whichever raised it.
  const warnContinueRef = useRef(null);
  // Whether the warning showing was raised by scheduling: its button then says Schedule anyway.
  const [warnSchedules, setWarnSchedules] = useState(false);

  // Baseline values captured at open time — updated after each successful keep-open save
  // so isDirty() reflects changes since the last save, not since the modal opened.
  const initialBodyRef = useRef(composeData?.body || '');
  const initialCcRef = useRef(normalizeTo(autoInit.cc));
  const initialBccRef = useRef(normalizeTo(autoInit.bcc));
  // Start at fwdAttachments.length so pre-loaded forwarded attachments aren't dirty.
  // True when the compose was opened by clicking an existing draft from the list.
  // Used by handleClose to decide whether to prompt about an unmodified draft, and to keep a From
  // switch from swapping the automatic Cc and Bcc. A message reopened by undo send keeps what its
  // composer had: one that was only autosaved has a draft by then, but was not opened from one.
  const draftWasPreExisting = useRef(composeData?.restored
    ? !!composeData.draftWasPreExisting
    : composeData?.draftUid != null);
  // A message reopened after undo send is newer than its draft, if it has one at all (and a
  // draft never has the attachments), so it counts as unsaved until it is saved.
  const unsavedRestoreRef = useRef(!!composeData?.restored);
  const [showCc, setShowCc] = useState(autoInit.cc.length > 0);
  const [showBcc, setShowBcc] = useState(autoInit.bcc.length > 0);
  const ccInputRef = useRef(null);
  const bccInputRef = useRef(null);
  // A row opened from its button takes the cursor; one that opens by itself (an automatic Cc or
  // Bcc, Reply All) leaves it where it is. flushSync mounts the row within the click, because iOS
  // raises the keyboard only for focus given while it is handling the tap.
  const openCc = () => { flushSync(() => setShowCc(true)); ccInputRef.current?.focus(); };
  const openBcc = () => { flushSync(() => setShowBcc(true)); bccInputRef.current?.focus(); };
  // Recipients a pasted or typed `mailto:` names for Cc or Bcc, in whichever field it went: into
  // those fields, shown if they were hidden.
  const addCopies = ({ cc = [], bcc = [] }) => {
    if (cc.length) { setCcChips(prev => withNewChips(prev, cc)); setShowCc(true); }
    if (bcc.length) { setBccChips(prev => withNewChips(prev, bcc)); setShowBcc(true); }
  };

  // Re-apply on mount — guards against Zustand state not being ready during first render
  useEffect(() => {
    if (composeData?.to?.length) setToChips(parseChips(composeData.to));
    if (autoInit.cc.length) { setCcChips(autoInit.cc); setShowCc(true); }
    if (autoInit.bcc.length) { setBccChips(autoInit.bcc); setShowBcc(true); }
    if (composeData?.subject) setSubject(composeData.subject);
    if (composeData?.body !== undefined) setBody(composeData.body);
    if (composeData?.quotedBody !== undefined) setQuotedBody(composeData.quotedBody);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- form initialisation runs once on mount; re-running on composeData changes would reset user edits

  const fromResolved = resolveFrom(fromValue);
  const fromAccount = accounts.find(a => a.id === fromResolved.accountId);
  const fromAlias = fromResolved.aliasId
    ? fromAccount?.aliases?.find(al => al.id === fromResolved.aliasId)
    : null;
  const fromSignature = fromAlias
    ? (fromAlias.signature !== null && fromAlias.signature !== undefined ? fromAlias.signature : fromAccount?.signature || null)
    : (fromAccount?.signature || null);

  const getSuggestions = useCallback(async (q) => {
    try {
      const data = await api.suggestContacts(q);
      return data.contacts || [];
    } catch { return []; }
  }, []);

  const [replyAll, setReplyAll] = useState(() => !!composeData?.isReplyAll);
  const initialFocus = initialComposeFocus({ isReply, isForward });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(() => composeData?.sendError || (composeData?.unsupportedFrom ? t('compose.unsupportedDraftFrom', { defaultValue: 'Choose a configured sender before saving or sending this draft.' }) : ''));
  const [priority, setPriority] = useState(() => composeData?.priority || 'normal');
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [pos, setPos] = useState(null);
  const [customSize, setCustomSize] = useState(() => {
    try {
      const saved = localStorage.getItem('mailflow_compose_size');
      if (!saved) return null;
      const { width, height } = JSON.parse(saved);
      return {
        width:  Math.min(Math.max(360, width),  window.innerWidth  - 16),
        height: Math.min(Math.max(200, height), window.innerHeight - 40),
      };
    } catch { return null; }
  });
  const [showReplyType, setShowReplyType] = useState(false);
  const [htmlMode, setHtmlMode] = useState(false);
  const [htmlSource, setHtmlSource] = useState('');
  const [aiStatus, setAiStatus] = useState(null);
  // A reply's AI menu offers Reply with AI in place of Write draft only where the reading pane
  // offers it: with both the writing assistant and summaries on.
  const aiReplyEnabled = isReply && aiReplyAvailable(aiStatus, plaintextEmail);
  // A reply opened by the message view's "Reply with AI" starts with the panel waiting for the
  // instruction.
  const [aiPanel, setAiPanel] = useState(() => (composeData?.aiReply && isReply
    ? { action: 'reply', status: 'input', instruction: '', text: '' }
    : null));
  const aiAbortRef = useRef(null);
  // The conversation "Reply with AI" writes from, loaded once and reused when the user rewords
  // the instruction.
  const aiReplyConversationRef = useRef(null);
  // Stable idempotency key for the current logical send. Generated on the first send
  // attempt, reused across retries (so a retry after a lost response dedupes rather than
  // double-sending), and cleared on success. Fixes audit finding [1].
  const idempotencyKeyRef = useRef(null);
  const replyTypeRef = useRef(null);
  const textareaRef = useRef(null);
  const sourceTextareaRef = useRef(null);
  const [contextToolRequest, setContextToolRequest] = useState(null);
  const fileInputRef = useRef(null);
  const imageInputRef = useRef(null);
  const signatureRef = useRef(null);
  const quotedHtmlRef = useRef(null);
  const composeWindowRef = useRef(null);
  const posRef = useRef(null);
  const customSizeRef = useRef(null);
  const dragCleanupRef = useRef(null);
  posRef.current = pos;
  customSizeRef.current = customSize;

  // A reopened draft saved without a signature ('') starts with the signature turned off, but the
  // From signature is kept ready, so turning it on shows it.
  const [plainSig, setPlainSig] = useState(() => stripHtml(composeData?.signature || fromSignature || ''));
  // Tracks the user's current (possibly edited) rich-text signature; kept current by onInput.
  const signatureContentRef = useRef(DOMPurify.sanitize(composeData?.signature || fromSignature || ''));
  const [hasRichSignature, setHasRichSignature] = useState(() => Boolean(signatureContentRef.current));
  // Whether this message goes out with the signature (#555). A reopened draft says so itself
  // ('' is off; utils/composeSignature.js); otherwise it follows the From mailbox's default, again
  // whenever From changes. Off keeps the signature's text, so turning it back on restores edits.
  const [signatureEnabled, setSignatureEnabled] = useState(() => resolveSignatureEnabled(fromAccount, composeData?.signature));
  const signatureToggledRef = useRef(false);
  // The From value whose mailbox default was last applied; null until the accounts have loaded.
  const signatureDefaultForRef = useRef(fromAccount ? fromValue : null);
  const signatureAutoChangedRef = useRef(false);
  // A sender change can reveal a previously absent signature editor. Populate
  // it on mount; a stable callback preserves edits and the caret on rerenders.
  const attachSignatureEditor = useCallback(node => {
    signatureRef.current = node;
    if (node) node.innerHTML = signatureContentRef.current;
  }, []);
  // Prevents the signature from being reset by a store refresh (same fromValue, accounts updated).
  const signatureInitializedRef = useRef(false);
  const prevFromValueRef = useRef(fromValue);
  // The accounts can arrive after the composer: one reopened on unlock mounts before the accounts
  // are loaded again (locking clears them), and with none to check against no From is chosen.
  // Choose it once they are here, as on opening: the signature below takes it as the initial From,
  // not a change, so a reopened message keeps the signature it had.
  useEffect(() => {
    if (fromValue || unsupportedSenderRef.current || !accounts.length) return;
    const value = initialFromValue();
    if (!value) return;
    prevFromValueRef.current = value;
    setFromValue(value);
  }, [accounts]); // eslint-disable-line react-hooks/exhaustive-deps -- only the accounts arriving re-runs it; fromValue set here or by the user ends it

  // Edit/save timestamps driving the autosave rule. Refs, not state: they are written from the
  // editor's onUpdate on every keystroke and must never cause a render. Both are seeded at mount
  // so a freshly opened composer is not treated as idle-since-forever or unsaved-since-epoch.
  const lastEditAtRef = useRef(Date.now());
  const lastSaveAtRef = useRef(Date.now());
  const bodyEditedRef = useRef(false);
  const draftPointerRef = useRef({ uid: composeData?.draftUid ?? null, folder: composeData?.draftFolder ?? null, accountId: composeData?.draftAccountId ?? composeData?.accountId ?? null });
  // Set once Discard starts (#573): saves refuse to run, so none can recreate the draft being deleted.
  const discardedRef = useRef(false);
  const [discarding, setDiscarding] = useState(false);

  const editor = useEditor({
    extensions: createComposeExtensions(t('compose.bodyPh')),
    // A plain-text draft has to become HTML first, or the editor collapses its line breaks.
    content: composeData?.bodyIsHtml === false
      ? aiTextToHtml(composeData.body)
      : composeData?.body || '',
    // TipTap rewrites the HTML it loads, so a draft saved by another client never equals its
    // own source. Baseline on what the editor holds, or merely opening a draft counts as an
    // edit and autosave replaces it, expunging the original along with its attachments.
    onCreate: ({ editor: created }) => {
      if (!plaintextEmail) initialBodyRef.current = created.isEmpty ? '' : created.getHTML();
    },
    // Records edit time in a ref only. Deliberately does not touch state: this fires on every
    // transaction, and re-rendering the composer per keystroke would be a real regression.
    onUpdate: () => { bodyEditedRef.current = true; lastEditAtRef.current = Date.now(); },
    // Not when the AI panel opens with the composer: its instruction field takes the focus.
    autofocus: initialFocus === 'editor' && !plaintextEmail && !composeData?.aiReply ? 'start' : false,
    immediatelyRender: false,
    editorProps: createComposeEditorProps(),
  });

  useEffect(() => {
    if (!editor || isReply || isForward) return;
    const size = localStorage.getItem('mailflow_compose_font_size') || DEFAULT_FONT_SIZE;
    const family = localStorage.getItem('mailflow_compose_font_family');
    editor.commands.setFontSize(size);
    if (family) editor.commands.setFontFamily(family);
  }, [editor, isReply, isForward]);

  const insertImageIntoEditor = useCallback(async (file) => {
    if (!file || !file.type.startsWith('image/')) return;
    try {
      const image = await prepareEditorImage(file);
      editor?.chain().focus().setImage(editorImageAttrs(image)).run();
    } catch { /* intentional */ }
  }, [editor]);

  // Track visible viewport height so the compose panel shrinks with the keyboard.
  // Also pin the panel's top edge to the visual viewport to prevent it shifting
  // up when iOS scrolls the layout viewport after a keyboard appears.
  const [viewportHeight, setViewportHeight] = useState(
    () => window.visualViewport?.height ?? window.innerHeight
  );
  const composePanelRef = useRef(null);
  useEffect(() => {
    if (!isMobile) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setViewportHeight(vv.height);
      // Apply top and height directly to the DOM — avoids a re-render on every
      // scroll/resize tick. Updating height here (not just top) ensures the panel
      // shrinks immediately when the keyboard opens rather than waiting a frame,
      // which would leave it extending behind the keyboard.
      if (composePanelRef.current) {
        composePanelRef.current.style.top = vv.offsetTop + 'px';
        composePanelRef.current.style.height = vv.height + 'px';
      }
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [isMobile]);

  useEffect(() => {
    const clamp = () => {
      if (!posRef.current) return;
      const w = customSizeRef.current?.width || 540;
      setPos(prev => prev ? {
        x: Math.max(0, Math.min(window.innerWidth - w, prev.x)),
        y: Math.max(0, Math.min(window.innerHeight - 40, prev.y)),
      } : prev);
    };
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, []);

  // On mobile, prevent iOS from auto-zooming when inputs are focused.
  // All inputs already use 16px font-size but iOS can still scale on focus
  // inside position:fixed overlays. Restore the original content on unmount.
  useEffect(() => {
    if (!isMobile) return;
    const meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    const original = meta.content;
    if (!original.includes('maximum-scale')) {
      meta.content = original + ', maximum-scale=1';
    }
    return () => { meta.content = original; };
  }, [isMobile]);

  useEffect(() => {
    api.ai.status().then(setAiStatus).catch(() => {});
    return () => { aiAbortRef.current?.abort(); };
  }, []);

  // Position cursor at top for replies/forwards
  useEffect(() => {
    if (initialFocus === 'editor' && textareaRef.current) {
      textareaRef.current.setSelectionRange(0, 0);
      textareaRef.current.focus();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- cursor positioning runs once on mount; re-running on isReply/isForward changes is not desired

  // Close reply type dropdown on outside click
  useEffect(() => {
    if (!showReplyType) return;
    const handler = (e) => {
      if (replyTypeRef.current && !replyTypeRef.current.contains(e.target)) {
        setShowReplyType(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showReplyType]);

  const handleTitleDragStart = useCallback((e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, select, a')) return;
    if (maximized) return;
    e.preventDefault();
    const el = composeWindowRef.current;
    if (!el) return;
    // Cancel any in-progress interaction before starting a new one.
    dragCleanupRef.current?.({ commit: false });
    const captureEl = e.currentTarget;
    const pointerId = e.pointerId;
    captureEl.setPointerCapture(pointerId);
    // Finish any entry animation so the measured position is the final one.
    el.getAnimations().forEach(a => a.finish());
    // In layout pixels, not screen pixels: see utils/frameGeometry.js (#591).
    const start = frameGeometry(el);
    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startX = start.x;
    const startY = start.y;
    const { w, h } = start;
    // Immediately switch from bottom/right to top/left in the DOM — no re-render
    // needed, so there is no frame where the window jumps to a stale position.
    el.style.bottom = '';
    el.style.right = '';
    el.style.top = startY + 'px';
    el.style.left = startX + 'px';
    // Sync React state so subsequent re-renders use the pos !== null style branch.
    setPos({ x: startX, y: startY });
    document.body.style.cursor = 'grabbing';
    document.body.style.userSelect = 'none';
    let curX = startX;
    let curY = startY;
    // Mutate the DOM directly during drag — avoids a React re-render on every
    // pointermove event, which was the source of lag and jerkiness.
    const onMove = (ev) => {
      curX = Math.max(0, Math.min(start.viewW - w, startX + (ev.clientX - startMouseX) / start.scale));
      curY = Math.max(0, Math.min(Math.max(0, start.viewH - h), startY + (ev.clientY - startMouseY) / start.scale));
      el.style.left = curX + 'px';
      el.style.top = curY + 'px';
    };
    const cleanup = ({ commit = true } = {}) => {
      captureEl.removeEventListener('pointermove', onMove);
      captureEl.removeEventListener('pointerup', cleanup);
      captureEl.removeEventListener('pointercancel', cleanupNoCommit);
      window.removeEventListener('blur', cleanupNoCommit);
      if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      dragCleanupRef.current = null;
      // Commit final position to React state; React will reconcile to the same
      // pixel values already in the DOM so there is no visible jump.
      if (commit) setPos({ x: curX, y: curY });
    };
    const cleanupNoCommit = () => cleanup({ commit: false });
    dragCleanupRef.current = cleanup;
    captureEl.addEventListener('pointermove', onMove);
    captureEl.addEventListener('pointerup', cleanup);
    captureEl.addEventListener('pointercancel', cleanupNoCommit);
    window.addEventListener('blur', cleanupNoCommit);
  }, [maximized]);

  const handleResizeDragStart = useCallback((e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = composeWindowRef.current;
    if (!el) return;
    // Cancel any in-progress interaction before starting a new one.
    dragCleanupRef.current?.({ commit: false });
    const captureEl = e.currentTarget;
    const pointerId = e.pointerId;
    captureEl.setPointerCapture(pointerId);
    el.getAnimations().forEach(a => a.finish());
    const start = frameGeometry(el);
    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startWidth = start.w;
    const startHeight = start.h;
    // Switch to top/left positioning if not already positioned.
    el.style.bottom = '';
    el.style.right = '';
    if (!el.style.top) el.style.top = start.y + 'px';
    if (!el.style.left) el.style.left = start.x + 'px';
    setPos(prev => prev ?? { x: start.x, y: start.y });
    document.body.style.cursor = 'nwse-resize';
    document.body.style.userSelect = 'none';
    let curW = startWidth;
    let curH = startHeight;
    const onMove = (ev) => {
      curW = Math.min(start.viewW - 16, Math.max(360, startWidth + (ev.clientX - startMouseX) / start.scale));
      curH = Math.min(start.viewH - 40, Math.max(200, startHeight + (ev.clientY - startMouseY) / start.scale));
      el.style.width = curW + 'px';
      el.style.height = curH + 'px';
    };
    const cleanup = ({ commit = true } = {}) => {
      captureEl.removeEventListener('pointermove', onMove);
      captureEl.removeEventListener('pointerup', cleanup);
      captureEl.removeEventListener('pointercancel', cleanupNoCommit);
      window.removeEventListener('blur', cleanupNoCommit);
      if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      dragCleanupRef.current = null;
      if (commit) {
        setCustomSize({ width: curW, height: curH });
        try { localStorage.setItem('mailflow_compose_size', JSON.stringify({ width: curW, height: curH })); } catch { /* localStorage unavailable */ }
      }
    };
    const cleanupNoCommit = () => cleanup({ commit: false });
    dragCleanupRef.current = cleanup;
    captureEl.addEventListener('pointermove', onMove);
    captureEl.addEventListener('pointerup', cleanup);
    captureEl.addEventListener('pointercancel', cleanupNoCommit);
    window.addEventListener('blur', cleanupNoCommit);
  }, []);

  useEffect(() => { return () => { dragCleanupRef.current?.({ commit: false }); }; }, []);

  // Initialise/reset the signature when the From identity changes, or when the
  // signature first becomes available (accounts loaded after component mount).
  // Does NOT reset on plain accounts-data refreshes (same fromValue, new array
  // reference) so that user edits survive background IMAP sync re-renders.
  useEffect(() => {
    const fromValueChanged = fromValue !== prevFromValueRef.current;
    if (fromValueChanged) {
      prevFromValueRef.current = fromValue;
      signatureInitializedRef.current = false;
    }
    // A reopened draft supplies the signature it was saved with ('' meaning "already in the
    // body, render none"). Honour it for the first initialisation only, so switching the From
    // identity afterwards still swaps in that account's signature. See utils/draftSignature.js.
    if (!signatureInitializedRef.current && !fromValueChanged && composeData?.signature !== undefined) {
      signatureInitializedRef.current = true;
      const draftSig = DOMPurify.sanitize(composeData.signature || fromSignature || '');
      if (signatureRef.current) signatureRef.current.innerHTML = draftSig;
      signatureContentRef.current = draftSig;
      setHasRichSignature(Boolean(draftSig));
      setPlainSig(stripHtml(draftSig));
      return;
    }
    if (!signatureInitializedRef.current && fromSignature != null) {
      signatureInitializedRef.current = true;
      const sanitized = DOMPurify.sanitize(fromSignature);
      if (signatureRef.current) signatureRef.current.innerHTML = sanitized;
      signatureContentRef.current = sanitized;
      setHasRichSignature(Boolean(sanitized));
      setPlainSig(stripHtml(fromSignature));
    } else if (fromValueChanged && fromSignature == null) {
      signatureContentRef.current = '';
      setHasRichSignature(false);
      setPlainSig('');
    }
  }, [fromValue, fromSignature, composeData?.signature]);

  // Apply the From mailbox's "show signature by default" when From changes, and once when the
  // accounts load after the composer opened, unless a reopened draft or the user already decided.
  useLayoutEffect(() => {
    if (!fromAccount || signatureDefaultForRef.current === fromValue) return;
    const accountsJustLoaded = signatureDefaultForRef.current === null;
    signatureDefaultForRef.current = fromValue;
    if (accountsJustLoaded && (composeData?.signature !== undefined || signatureToggledRef.current)) return;
    const next = resolveSignatureEnabled(fromAccount);
    if (next !== signatureEnabled) {
      signatureAutoChangedRef.current = true;
      setSignatureEnabled(next);
    }
  }, [fromValue, fromAccount]); // eslint-disable-line react-hooks/exhaustive-deps -- applies the default on a From change or account load only, never when the user toggles

  // Swap the automatic Cc and Bcc when From moves to another account, or when the account loads
  // after the composer opened (#491). An alias keeps its account's id, so it changes nothing. The
  // baselines follow the swap only while nothing has been saved: after an autosave they describe
  // the saved draft, and the switch must stay an edit so the next save writes the new From and
  // lists together. A layout effect, so the chips change in the same commit as the baselines: a
  // passive one renders them a task later, and an autosave in between would see old chips
  // against new baselines.
  useLayoutEffect(() => {
    const auto = autoRef.current;
    if (draftWasPreExisting.current || !fromAccount || fromAccount.id === auto.accountId) return;
    const next = swapAccountFields({
      fields: { to: toChips, cc: ccChips, bcc: bccChips },
      auto,
      lists: autoListsOf(fromAccount),
    });
    autoRef.current = { ...next.auto, accountId: fromAccount.id };
    if (draftUid == null) {
      if (normalizeTo(ccChips) === initialCcRef.current) { initialCcRef.current = normalizeTo(next.cc); if (initialSavedSnapshotRef.current) initialSavedSnapshotRef.current.cc = next.cc; }
      if (normalizeTo(bccChips) === initialBccRef.current) { initialBccRef.current = normalizeTo(next.bcc); if (initialSavedSnapshotRef.current) initialSavedSnapshotRef.current.bcc = next.bcc; }
      if (initialSavedSnapshotRef.current) composeSwitchRef.current.markSaved(initialSavedSnapshotRef.current);
    }
    setCcChips(next.cc);
    setBccChips(next.bcc);
    if (next.cc.length) setShowCc(true);
    if (next.bcc.length) setShowBcc(true);
  }, [fromAccount?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- reacts to the From account only; the chips and baselines are read as they stand at that moment

  // Initialise quoted HTML contentEditable once on mount (ref-based to avoid React cursor conflicts)
  useEffect(() => {
    if (quotedHtmlRef.current && quotedBodyHtml) {
      // Strip <style> blocks — marketing emails use global rules like "div { margin: 0 !important }"
      // that leak out of contentEditable into the app UI. Inline style attributes are preserved.
      // Images load only through MailFlow (utils/appEmailHtml.js): this is the app's page, not the
      // email frame, and its CSP would let a sender's image through.
      quotedHtmlRef.current.innerHTML = sanitizeEmailForApp(quotedBodyHtml, { FORBID_TAGS: ['style'] });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Chrome re-evaluates spell check state for all contentEditable elements whenever new ones
  // are added to the DOM (e.g. signature + quoted body divs in reply/forward). Setting the
  // IDL property directly after all elements are mounted is more reliable than the HTML
  // attribute alone for programmatically-created editors.
  useEffect(() => {
    if (editor?.view?.dom) {
      editor.view.dom.spellcheck = true;
    }
  }, [editor]);

  // Files the user picked or dropped, added as attachments. A name already attached is not added
  // twice.
  const addAttachmentFiles = (files) => {
    files.forEach(file => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const base64 = ev.target.result.split(',')[1];
        setAttachments(prev => {
          if (prev.some(a => a.name === file.name)) return prev;
          return [...prev, { name: file.name, size: file.size, type: file.type, data: base64 }];
        });
      };
      reader.readAsDataURL(file);
    });
  };

  const handleFileSelect = (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    addAttachmentFiles(files);
    e.target.value = '';
  };

  // Files dragged in from the desktop are attached wherever in the composer they are dropped, and
  // never opened by the browser in place of the app. Only a drag that carries files counts, so text
  // dragged within the editor still moves as before. dragenter and dragleave fire for every child
  // crossed, so the overlay follows a count rather than the last event.
  const [dropActive, setDropActive] = useState(false);
  const dragDepthRef = useRef(0);
  const carriesFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  const dropHandlers = {
    onDragEnter: (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDropActive(true);
    },
    onDragOver: (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e) => {
      if (!carriesFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDropActive(false);
    },
    onDrop: (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDropActive(false);
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length) addAttachmentFiles(files);
    },
  };
  const dropOverlay = dropActive && (
    <div aria-hidden="true" style={{
      position: 'absolute', inset: 0, zIndex: 50, pointerEvents: 'none',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'color-mix(in srgb, var(--accent) 14%, transparent)', backdropFilter: 'blur(1px)',
      border: '2px dashed var(--accent)', borderRadius: 'inherit',
      color: 'var(--accent)', fontSize: 15, fontWeight: 600,
    }}>
      {t('compose.dropToAttach')}
    </div>
  );

  const handleKeyDown = (e) => {
    if (isComposeSendShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      handleSend();
    } else if (isSendLaterShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      // With nothing to schedule yet (no recipient, or the hold not taken), it does what Send
      // would, so the same checks speak, rather than open a menu that can do nothing.
      if (noRecipients || (scheduledEdit && !holdReady)) handleSend();
      else if (!sending) { setSendLaterView('root'); setSendLaterOpen(true); }
    }
  };

  const handleAiAction = async (action) => {
    aiAbortRef.current?.abort();
    // "Reply with AI" waits for the user's instruction before it asks for anything.
    if (action === 'reply') {
      setAiPanel({ action, status: 'input', instruction: '', text: '' });
      return;
    }
    const controller = new AbortController();
    aiAbortRef.current = controller;

    // One newline per paragraph, as the composer draws them: getText's default separator is a
    // blank line, so a single Enter reached the model as one and came back from Apply as a new
    // empty paragraph. This way a blank line from the model is one the user typed.
    const currentText = plaintextEmail ? body
      : (htmlMode ? stripTags(htmlSource) : (editor?.getText({ blockSeparator: '\n' }) ?? ''));

    const toStr = [...toChips, ...parseChips(toInput)].join(', ');
    const PROMPTS = {
      draft: {
        system: 'You are a professional email writing assistant. Write a complete, well-structured email based on the provided subject and recipient context. Return only the email body text. Use plain text with no markdown or HTML. Use double newlines between paragraphs.',
        user: `Subject: ${subject || '(none)'}\nTo: ${toStr || '(none)'}\n\nWrite a complete professional email.`,
      },
      improve: {
        system: 'You are a professional email writing assistant. Improve the following email for clarity, tone, and professionalism. Return only the improved email body text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
      shorten: {
        system: 'You are a professional email writing assistant. Shorten the following email while preserving all key information. Return only the shortened email body text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
      grammar: {
        system: 'You are a professional email writing assistant. Fix the grammar, spelling, and punctuation in the following email without changing its meaning. Return only the corrected text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
    };
    const { system, user } = PROMPTS[action] || PROMPTS.draft;
    // Improve, Shorten and Grammar replace the whole draft with their result (applyAiText), so
    // a draft cut to fit the request lost everything past the cut on Apply. One too long is
    // refused instead (#633).
    if (user.length > AI_MESSAGE_MAX_CHARS) {
      const fmt = new Intl.NumberFormat(i18n.language);
      setAiPanel({ action, status: 'error', text: t('compose.toolbar.aiTooLong', { count: fmt.format(user.length), max: fmt.format(AI_MESSAGE_MAX_CHARS) }) });
      return;
    }
    // The signature handleSend will add (none while the toggle is off, #555), and the sender's
    // name, so the model neither adds a sign-off above the real signature nor invents a
    // [Your Name]. See utils/aiSenderNote.js. The name skips the account's display name, which
    // is a label such as "Work Gmail".
    const senderNote = aiSenderNote({
      name: fromAlias ? fromAlias.name : fromAccount?.sender_name,
      signature: !signatureEnabled ? '' : plaintextEmail ? plainSig : signatureText(signatureContentRef.current),
      rewriting: action !== 'draft',
    });
    const messages = [
      { role: 'system', content: `${system}\n\n${senderNote}` },
      { role: 'user', content: user },
    ];

    setAiPanel({ action, status: 'generating', text: '' });

    try {
      const fullText = await api.ai.chat(messages, {
        purpose: 'compose',
        signal: controller.signal,
        onDelta: (text) => setAiPanel(p => p ? { ...p, text } : p),
      });
      setAiPanel(p => p ? { ...p, status: 'done', text: fullText } : p);
    } catch (err) {
      if (err.name !== 'AbortError') {
        // Refused: AI is off for this user, or the writing assistant is off for everyone (#644).
        const text = err.code === 'ai_user_disabled' ? t('compose.toolbar.aiNotAllowed')
          : err.code === 'ai_feature_disabled' ? t('compose.toolbar.aiFeatureOff')
            : err.message;
        setAiPanel(p => p ? { ...p, status: 'error', text } : p);
      }
    }
  };

  // Writes the reply from the conversation and the user's instruction. The conversation is read
  // first (the panel says so meanwhile); then the text streams in like the other actions.
  const generateReply = async (instruction) => {
    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiPanel({ action: 'reply', status: 'reading', instruction, text: '' });

    try {
      if (!aiReplyConversationRef.current) {
        const conversation = await loadReplyConversation({
          threadId: composeData?.threadId,
          inReplyTo: composeData?.inReplyTo,
          accountId: composeData?.accountId,
          quotedBody,
          originalFrom: composeData?.originalFrom,
          subject,
          accounts,
        }, { getThread: api.getThread, getMessageBody: api.getMessageBody, resolveMessage: api.resolveMessage });
        // Kept only when something was found, so a failed load is tried again next time.
        if (conversation.messages.length) aiReplyConversationRef.current = conversation;
      }
      if (controller.signal.aborted) return;
      const loaded = aiReplyConversationRef.current || { messages: [], leftOut: 0 };
      const { messages, partial } = buildReplyPrompt({
        conversation: loaded.messages,
        leftOut: loaded.leftOut,
        instruction,
        subject,
        senderName: fromAlias?.name || fromAccount?.sender_name || fromAccount?.name,
        hasSignature: signatureEnabled && !!stripHtml(signatureContentRef.current || '').trim(),
      });
      // What was left out is said under the suggestion, as a cut summary is (#633).
      setAiPanel(p => p ? { ...p, status: 'generating', partial } : p);
      const fullText = await api.ai.chat(messages, {
        // A draft written from received mail: the server holds it to both the writing assistant
        // and summaries switches (#644).
        purpose: 'reply',
        signal: controller.signal,
        onDelta: (text) => setAiPanel(p => p ? { ...p, text } : p),
      });
      setAiPanel(p => p ? { ...p, status: 'done', text: fullText } : p);
    } catch (err) {
      if (err.name !== 'AbortError') {
        // Refused: AI is off for this user, or one of the two switches is off for everyone, which
        // the message names.
        const text = err.code === 'ai_user_disabled' ? t('compose.toolbar.aiNotAllowed')
          : err.code === 'ai_feature_disabled'
            ? t(err.feature === 'summarize' ? 'message.aiFeatureOff' : 'compose.toolbar.aiFeatureOff')
            : err.message;
        setAiPanel(p => p ? { ...p, status: 'error', text } : p);
      }
    }
  };

  const closeAiPanel = () => {
    aiAbortRef.current?.abort();
    setAiPanel(null);
  };

  const applyAiText = () => {
    if (!aiPanel?.text || !editor) return;
    editor.commands.setContent(aiTextToHtml(aiPanel.text));
    setAiPanel(null);
  };

  // The checks Send, Send later and Update share, in this order. Resolves the sender, or null when
  // the message cannot go yet. `resume(opts)` carries on later: once a draft save in progress is
  // done, or from a warning's "Send anyway".
  const readyToSubmit = async ({ skipSubjectWarn = false, skipAttachWarn = false } = {}, resume, { scheduling = false } = {}) => {
    if (useStore.getState().user?.id !== composeOwner) return null;
    if (sending || sendingRef.current || sendWaitingRef.current) return null;
    if (composeSwitchRef.current?.isSaving()) {
      sendWaitingRef.current = true;
      try { await composeSwitchRef.current.waitForIdle(); }
      finally { sendWaitingRef.current = false; }
      const active = useStore.getState();
      if (active.composing && active.composeSession === composeSession) resume({ skipSubjectWarn, skipAttachWarn });
      return null;
    }
    if (unsupportedSenderRef.current) { setError(t('compose.unsupportedDraftFrom', { defaultValue: 'Choose a configured sender before saving or sending this draft.' })); return null; }
    if (composeData?.unresolvedExternalAttachments) {
      setError(t('compose.draftHasAttachments'));
      return null;
    }
    const { accountId, aliasId } = resolveFrom(fromValue);
    const toFinal = [...toChips, ...parseChips(toInput)];
    if (!toFinal.length || !accountId) return null;

    if (!skipSubjectWarn && subject.trim() === '') {
      warnContinueRef.current = resume;
      setWarnSchedules(scheduling);
      setShowEmptySubjectWarn(true);
      return null;
    }

    if (!skipAttachWarn) {
      // What the sender wrote, without quoted mail (#870).
      const composedText = plaintextEmail
        ? writtenText(body)
        : (htmlMode ? writtenHtmlText(htmlSource) : writtenEditorText(editor?.state?.doc));
      const hasAttachmentWord = mentionsAttachment(composedText, t('compose.attachmentKeywords').split('|'));
      const hasNoAttachment = attachments.length === 0 && fwdAttachments.length === 0 && scheduledAttachments.length === 0;
      if (hasAttachmentWord && hasNoAttachment) {
        warnContinueRef.current = resume;
        setWarnSchedules(scheduling);
        setShowForgottenAttachWarn(true);
        return null;
      }
    }
    return { accountId, aliasId };
  };
  const continueAfterWarning = (opts) => (warnContinueRef.current || sendRef.current)(opts);

  // The message as Send, Send later and Update send it (design 5.1): the request body without
  // the undo window and the draft pointer, and what the composer needs to put it back.
  const buildSendPayload = (accountId, aliasId) => {
    const toFinal = [...toChips, ...parseChips(toInput)];
    const bodyToSend = plaintextEmail ? body : (htmlMode ? htmlSource : (editor?.getHTML() ?? ''));
    const typedCopies = pendingCopies(toInput, ccInput, bccInput);
    const ccFinal = withNewChips([...ccChips, ...parseChips(ccInput)], typedCopies.cc);
    const bccFinal = withNewChips([...bccChips, ...parseChips(bccInput)], typedCopies.bcc);
    // Taken with the recipients it describes: From stays usable while the request is out.
    const autoAtSend = autoRef.current;
    const sentQuotedHtml = !plaintextEmail && (quotedBodyHtml != null || quotedHtmlRef.current)
      ? (quotedHtmlRef.current ? quotedHtmlRef.current.innerHTML : quotedBodyHtml)
      : null;
    const savedDraft = draftPointerRef.current;
    const hasDraft = savedDraft.uid != null && savedDraft.folder != null && savedDraft.accountId;
    const payload = {
      accountId,
      ...(aliasId ? { aliasId } : {}),
      to: toFinal,
      cc: ccFinal,
      bcc: bccFinal,
      subject,
      // Images shown through MailFlow's proxy go out as the email's own references.
      body: plaintextEmail ? bodyToSend : unproxyImages(bodyToSend),
      bodyIsHtml: !plaintextEmail,
      ...(quotedBody ? { quotedBody } : {}),
      ...(sentQuotedHtml != null ? { quotedBodyHtml: unproxyImages(sentQuotedHtml) } : {}),
      // Off sends an empty override, or the server would add the account's signature.
      ...(!signatureEnabled || signatureContentRef.current || fromSignature != null || composeData?.signature !== undefined
        ? { editedSignature: !signatureEnabled ? '' : plaintextEmail ? plainSig : unproxyImages(signatureContentRef.current) }
        : {}),
      inReplyTo: composeData?.inReplyTo,
      references: composeData?.references || undefined,
      ...(priority !== 'normal' ? { priority } : {}),
      ...(attachments.length ? {
        attachments: attachments.map(a => ({
          filename: a.name,
          content: a.data,
          encoding: 'base64',
          contentType: a.type || 'application/octet-stream',
        })),
      } : {}),
      // Attachments of forwarded messages go by part; whole messages forwarded as attachments
      // (#466) go by id, and the server attaches each one's raw source as an .eml.
      ...(fwdAttachments.some(a => !a.asMessage) ? {
        forwardedAttachments: fwdAttachments.filter(a => !a.asMessage).map(a => ({ messageId: a.messageId, part: a.part })),
      } : {}),
      ...(fwdAttachments.some(a => a.asMessage) ? {
        forwardedMessages: fwdAttachments.filter(a => a.asMessage).map(a => a.messageId),
      } : {}),
    };
    return { accountId, aliasId, toFinal, ccFinal, bccFinal, bodyToSend, sentQuotedHtml, autoAtSend, savedDraft, hasDraft, payload };
  };

  // Everything needed to put a message back in front of the user exactly as it went, attachments
  // included: after an undone send or schedule, or a send that failed once this composer is gone.
  // `built` is buildSendPayload's result.
  const buildRestoreData = ({ accountId, aliasId, toFinal, ccFinal, bccFinal, bodyToSend, sentQuotedHtml, autoAtSend, savedDraft, hasDraft }) => ({
    ...composeData,
    // A sender chosen since opening a draft from an address MailFlow cannot send as replaces it.
    unsupportedFrom: unsupportedSenderRef.current ? composeData?.unsupportedFrom : undefined,
    accountId,
    aliasId: aliasId || undefined,
    draftUid: hasDraft ? savedDraft.uid : null,
    draftFolder: hasDraft ? savedDraft.folder : null,
    draftAccountId: hasDraft ? savedDraft.accountId : null,
    to: toFinal,
    cc: ccFinal,
    bcc: bccFinal,
    subject,
    body: bodyToSend,
    quotedBody,
    quotedBodyHtml: sentQuotedHtml,
    // '' means no signature. The composer reads this as HTML, so plain text is escaped.
    signature: !signatureEnabled ? ''
      : plaintextEmail
        ? plainSig.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        : signatureContentRef.current,
    attachments,
    forwardedAttachments: fwdAttachments,
    priority,
    restored: true,
    autoRecipients: autoAtSend,
    draftWasPreExisting: draftWasPreExisting.current,
    sendError: undefined,
    // A message put back this way is the user's own text, not a request for another reply.
    aiReply: undefined,
  });

  // Locking replaces the mail view, and this composer with it, so hand what it holds to the store
  // first: the composer that opens after unlock then has the text since the last autosave, the
  // attachments, and the draft it saves into, rather than what it was opened with. A scheduled
  // message being edited keeps its own state, and a send in flight closes the composer anyway.
  const keepForLockRef = useRef(null);
  keepForLockRef.current = () => {
    if (scheduledEdit || sendingRef.current) return;
    const { accountId, aliasId } = resolveFrom(fromValue);
    useStore.getState().keepComposeForLock(composeSession, buildRestoreData(buildSendPayload(accountId, aliasId)));
  };
  useEffect(() => {
    const keep = () => keepForLockRef.current?.();
    window.addEventListener('mailflow:will-lock', keep);
    return () => window.removeEventListener('mailflow:will-lock', keep);
  }, []);

  const handleSend = async (opts = {}) => {
    // A scheduled message being edited is saved, not sent (Ctrl+Enter is Update there).
    if (scheduledEdit) return updateRef.current(opts);
    const from = await readyToSubmit(opts, o => sendRef.current(o));
    if (!from) return;
    const { accountId, aliasId } = from;

    localStorage.setItem('mailflow_last_from_account', accountId);
    sendingRef.current = true;
    setSending(true);
    setError('');
    // crypto.randomUUID needs a secure context; fall back for plain-HTTP LAN deployments.
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    const built = buildSendPayload(accountId, aliasId);
    const { savedDraft, hasDraft, payload } = built;
    try {
      const sendResult = await api.post('/mail/send', {
        ...payload,
        // The server holds the message this long so it can still be undone, and deletes the
        // draft only once the message is delivered. 0 (Undo Send Off) sends straight away:
        // the server answers delivered, not pending, so no Undo toast appears.
        undoSeconds: undoSendSeconds,
        ...(hasDraft ? { draft: { uid: savedDraft.uid, folder: savedDraft.folder, accountId: savedDraft.accountId } } : {}),
      }, { 'X-Idempotency-Key': idempotencyKeyRef.current });
      // Send confirmed — clear the key so a subsequent send from a reused modal gets a fresh one.
      idempotencyKeyRef.current = null;
      const replyThreadId = isReply ? composeData?.threadId : null;
      // Runs after this composer has closed (and for a held send, up to minutes later), so it
      // uses only the store and values captured here.
      const reportSent = (result) => {
        // Prefer the Sent folder the backend actually resolved to; fall back to the account's
        // mapping only if the response didn't carry one. Avoids navigating "View" to a stale
        // mapping (e.g. a non-selectable "[Gmail]" parent) that the send path bypassed (#386).
        const sentFolder = result?.sentFolder
          || accounts.find(a => a.id === accountId)?.folder_mappings?.sent
          || 'Sent';
        // The message was delivered; sentCopySaved:false means it couldn't be saved to the
        // account's Sent folder — tell the user so they know their record is incomplete.
        const sentCopyFailed = result?.sentCopySaved === false;
        addNotification({
          title: sentCopyFailed ? t('compose.sent.noCopy') : t('compose.sent.title'),
          body: subject || t('common.noSubject'),
          // When the Sent copy wasn't saved, omit the "View" action — it would navigate to a
          // Sent folder that doesn't contain the message.
          ...(sentCopyFailed ? {} : {
            onAction: () => openSentMessage(useStore, { accountId, folder: sentFolder, messageId: result?.messageId }),
            actionLabel: t('compose.sent.action'),
          }),
        });
        // The server refused some recipients at RCPT but took the rest, so the send succeeded
        // for everyone else. Keep this up until dismissed; a toast that times out is too easy
        // to miss for mail that never reached someone.
        if (result?.rejected?.length) {
          addNotification({
            type: 'error',
            title: subject || t('common.noSubject'),
            body: t('compose.sent.someRejected', { addresses: result.rejected.join(', ') }),
            allowWrap: true,
            persistent: true,
          });
        }
        if (replyThreadId) {
          const refreshThread = async () => {
            try {
              const data = await api.getThread(replyThreadId);
              if (data.messages?.length) setThreadMessages(replyThreadId, data.messages);
            } catch { /* best-effort refresh */ }
          };
          setTimeout(refreshThread, 3000);
          setTimeout(refreshThread, 10000);
        }
      };
      const active = useStore.getState();
      if (active.user?.id !== composeOwner) return;
      if (active.composing && active.composeSession === composeSession) closeCompose();

      if (sendResult?.pending) {
        // Everything needed to put this message back in front of the user exactly as it was sent,
        // attachments included, if they undo it or it fails once this composer is gone.
        const restoreData = buildRestoreData(built);
        const pendingId = sendResult.pendingId;
        const undoMs = undoWindowMs(sendResult.remainingMs, undoSendSeconds);
        const shownSubject = subject || t('common.noSubject');
        const { addNotification: notify, removeNotification } = useStore.getState();
        const undo = trackHeldSend(
          { pendingId, undoMs, subject: shownSubject },
          {
            restore: (sendError) => reopenCompose(useStore, { ...restoreData, ...(sendError ? { sendError } : {}) }),
            onSent: reportSent,
          },
          {
            getStatus: api.getSendStatus,
            cancel: api.cancelSend,
            notify,
            dismissUndo: () => {
              for (const n of useStore.getState().notifications) {
                if (n.heldSendId === pendingId) removeNotification(n.id);
              }
            },
            onOwnerChange: (stop) => {
              const owner = useStore.getState().user?.id;
              return useStore.subscribe(state => { if (state.user?.id !== owner) stop(); });
            },
            t,
          },
        );
        // The subject tells several held sends apart.
        notify({ title: t('compose.undoSend.sending', { subject: shownSubject }), heldSendId: pendingId, undoMs, onUndo: undo });
        return;
      }

      // Delivered straight away, by a server without undo send: the browser deletes the draft.
      if (hasDraft) {
        api.deleteDraft(savedDraft.accountId, savedDraft.uid, savedDraft.folder).catch(() => {});
      }
      reportSent(sendResult);
    } catch (err) {
      setError(sendErrorText(err, t));
      sendingRef.current = false;
      setSending(false);
    }
  };

  const sendRef = useRef(null);
  sendRef.current = handleSend;

  // What the composer was, kept with a scheduled message (the spec's `compose`), so the Scheduled
  // view can open it the same way again.
  const composeContext = () => ({
    ...(isReply ? { isReply: true, isReplyAll: replyAll } : {}),
    ...(isForward ? { isForward: true } : {}),
    ...(composeData?.threadId ? { threadId: composeData.threadId } : {}),
    ...(composeData?.originalFrom ? { originalFrom: composeData.originalFrom } : {}),
    ...(composeData?.allRecipients ? { allRecipients: composeData.allRecipients } : {}),
  });

  // After Send later or Update the composer closes as after Send, and a toast says when it goes,
  // with View, and for a new schedule Undo: the message is cancelled and comes back in the
  // composer as it was, as after undo send. It runs once this composer is gone, so it uses only
  // the store and what was captured here.
  const reportScheduled = (sendAt, undo = null) => {
    const owner = composeOwner;
    addNotification({
      title: t('compose.scheduleSend.scheduledFor', { when: formatSendAt(sendAt) }),
      body: subject || t('common.noSubject'),
      onAction: () => openScheduledView(useStore),
      ...(undo ? {
        undoMs: SCHEDULE_UNDO_MS,
        // Another action on this message in the Scheduled view dismisses this Undo (UNDO_FOR).
        [UNDO_FOR]: undo.id,
        // Once only: a second click while the toast fades out must not reopen it twice.
        onUndo: once(() => {
          if (useStore.getState().user?.id !== owner) return;
          return undoSchedule(undo, {
            cancel: api.scheduled.cancel,
            reopen: data => reopenCompose(useStore, data),
            notify: n => useStore.getState().addNotification(n),
            // Open goes to the message there, highlighted: a deleted one can be restored for minutes.
            openView: () => openScheduledView(useStore, undo.id),
            t,
            loadAttachments: data => withScheduledAttachments(data, undo.id, api.scheduled),
          });
        }),
      } : {}),
    });
  };
  const closeIfStillOpen = () => {
    const active = useStore.getState();
    if (active.user?.id !== composeOwner) return false;
    if (active.composing && active.composeSession === composeSession) closeCompose();
    return true;
  };

  // Send later (design 2.2): the server stores the message and, once that committed, deletes the
  // draft it was written in. The create key makes a retry find the message the first try made.
  const handleSchedule = async (sendAt, opts = {}) => {
    if (scheduledEdit) return updateRef.current({ ...opts, sendAt });
    const from = await readyToSubmit(opts, o => scheduleRef.current(sendAt, o), { scheduling: true });
    if (!from) return;
    const { accountId, aliasId } = from;

    localStorage.setItem('mailflow_last_from_account', accountId);
    sendingRef.current = true;
    setSending(true);
    setError('');
    if (!clientKeyRef.current) clientKeyRef.current = newClientKey();
    const built = buildSendPayload(accountId, aliasId);
    const { savedDraft, hasDraft, payload } = built;
    const timeZone = browserTimeZone();
    try {
      const result = await api.scheduled.create({
        ...payload,
        sendAt: sendAt.toISOString(),
        ...(timeZone ? { timeZone } : {}),
        clientKey: clientKeyRef.current,
        compose: composeContext(),
        ...(hasDraft ? { draft: { uid: savedDraft.uid, folder: savedDraft.folder, accountId: savedDraft.accountId } } : {}),
      });
      if (!closeIfStillOpen()) return;
      if (hasDraft) useStore.getState().invalidateReplyDrafts();
      // The server deleted the draft, so the message comes back without one, and autosave makes
      // a new one.
      const restoreData = { ...buildRestoreData({ ...built, hasDraft: false }), draftWasPreExisting: false };
      reportScheduled(result?.sendAt || sendAt, { id: result.id, restoreData });
    } catch (err) {
      setError(scheduleErrorText(err, t));
      sendingRef.current = false;
      setSending(false);
    }
  };
  const scheduleRef = useRef(null);
  scheduleRef.current = handleSchedule;

  // Saves the edit (PUT) under the version this composer opened, to go at `at`, or with `sendNow`
  // to go now (the server saves and sends it in one go, with an Undo). Resolves the server's
  // answer, or null when it did not save: a warning to answer first, a question (`retry` is how
  // its yes carries on), or a refusal, which is shown.
  const saveScheduled = async ({ at, sendNow = false, confirm, skipSubjectWarn, skipAttachWarn, resume, retry, scheduling = true }) => {
    const hold = holdRef.current;
    const from = await readyToSubmit({ skipSubjectWarn, skipAttachWarn }, resume, { scheduling });
    if (!from) return null;
    const { accountId, aliasId } = from;

    sendingRef.current = true;
    setSending(true);
    setError('');
    const { payload } = buildSendPayload(accountId, aliasId);
    const timeZone = browserTimeZone();
    try {
      const result = await api.scheduled.update(scheduledEdit.id, {
        ...payload,
        ...(sendNow ? { sendNow: true } : { sendAt: at.toISOString() }),
        ...(timeZone ? { timeZone } : {}),
        editToken: hold.token(),
        version: scheduledEdit.version,
        keepAttachments: scheduledAttachments.map(a => a.index),
        compose: composeContext(),
        ...(confirm ? { confirm: true } : {}),
      });
      hold.settle();
      setHoldReady(false);
      return result;
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      if (needsConfirmation(err)) {
        setScheduleQuestion({ kind: 'confirm', code: err.code, sendNow, retry });
        return null;
      }
      if (err.code === 'hold_lost') { hold.markLost(); setHoldReady(false); }
      setError(scheduleErrorText(err, t));
      return null;
    }
  };

  // Update (design 2.3): saves the edit to go at `sendAt` (a new time from the menu) or at the
  // time it had. `confirm` is the user's yes to the server's question about a message that may
  // already have gone out, or one a restored backup paused.
  const handleUpdate = async ({ sendAt: chosen, confirm = false, skipSubjectWarn = false, skipAttachWarn = false } = {}) => {
    if (!holdRef.current?.isHeld()) { setError(t('compose.scheduleSend.errors.notHeld')); return; }
    const at = chosen instanceof Date ? chosen : new Date(scheduledAt);
    if (checkSendAt(at)) {
      setError(t('compose.scheduleSend.errors.pickNewTime'));
      setSendLaterView('times');
      setSendLaterOpen(true);
      return;
    }
    const result = await saveScheduled({
      at, confirm, skipSubjectWarn, skipAttachWarn,
      resume: o => updateRef.current({ ...o, sendAt: chosen, confirm }),
      retry: () => updateRef.current({ sendAt: at, confirm: true, skipSubjectWarn: true, skipAttachWarn: true }),
    });
    if (!result || !closeIfStillOpen()) return;
    reportScheduled(result.sendAt || at);
  };
  const updateRef = useRef(null);
  updateRef.current = handleUpdate;

  // Send now (design 2.4, 5.1). Unchanged (or `stored`, after Discard changes), the message is
  // sent with this composer's hold token in one request: the server ends the hold and moves the
  // message to 10 s from now in the same UPDATE, so it is never released and due in between, and
  // the Undo puts back what it was before the hold. With changes, the save sends it now (PUT with
  // sendNow), also under the hold and in one request, and its Undo puts back the same: a paused or
  // failed message stays so, with the edit kept, and one whose time passed comes back paused. A
  // request that fails on the way changed nothing, and the composer still holds it.
  const handleSendNow = async ({ stored = false, confirm = false, skipSubjectWarn = false, skipAttachWarn = false } = {}) => {
    const hold = holdRef.current;
    if (!hold?.isHeld()) { setError(t('compose.scheduleSend.errors.notHeld')); return; }
    if (sending || sendingRef.current) return;
    if (stored || !isDirty()) return sendNowRef.current({ confirm });
    const saved = await saveScheduled({
      sendNow: true, confirm, skipSubjectWarn, skipAttachWarn, scheduling: false,
      resume: o => sendNowStartRef.current({ ...o, confirm }),
      retry: () => sendNowStartRef.current({ confirm: true, skipSubjectWarn: true, skipAttachWarn: true }),
    });
    if (!saved || !closeIfStillOpen()) return;
    // The window is counted from the answer: the request carried the whole message, and its
    // upload may have taken much of the 10 s that start when the server saved it.
    reportSentNow(scheduledEdit.id, saved, Date.now());
  };
  const sendNowStartRef = useRef(null);
  sendNowStartRef.current = handleSendNow;

  // The toast of a Send now that went through, with its Undo for what is left of the 10 s from
  // `started`. It runs once this composer is gone, so it uses only the store and what was captured.
  const reportSentNow = (id, result, started) => {
    const shownSubject = subject || t('common.noSubject');
    const owner = composeOwner;
    addNotification({
      title: t('compose.undoSend.sending', { subject: shownSubject }),
      undoMs: sendNowUndoMs(started),
      [UNDO_FOR]: id,
      onUndo: once(() => {
        if (useStore.getState().user?.id !== owner) return;
        return undoSendNow({ id, undoToken: result.undoToken, subject: shownSubject }, {
          undo: api.scheduled.undoSendNow,
          notify: n => useStore.getState().addNotification(n),
          t,
        });
      }),
    });
  };

  // Send now itself, with this composer's hold. A question the server asks keeps the message held
  // (No leaves the composer as it was).
  const sendNowFinish = async ({ confirm }) => {
    const hold = holdRef.current;
    sendingRef.current = true;
    setSending(true);
    setError('');
    const started = Date.now();
    const id = scheduledEdit.id;
    try {
      const result = await api.scheduled.sendNow(id, confirm, hold.token());
      hold.settle();
      setHoldReady(false);
      if (!closeIfStillOpen()) return;
      reportSentNow(id, result, started);
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      if (needsConfirmation(err)) {
        setScheduleQuestion({ kind: 'confirm', code: err.code, sendNow: true, retry: () => sendNowRef.current({ confirm: true }) });
        return;
      }
      if (err.code === 'hold_lost') { hold.markLost(); setHoldReady(false); }
      setError(scheduleErrorText(err, t));
    }
  };
  const sendNowRef = useRef(null);
  sendNowRef.current = sendNowFinish;

  // Unschedule (design 2.4): back to Drafts as an ordinary draft. The server deletes the scheduled
  // copy only once the draft is stored, so there is always one. Drafts carry no attachments, so a
  // message with any asks first.
  const handleUnschedule = async ({ skipAttachWarn = false } = {}) => {
    const hold = holdRef.current;
    if (!hold?.isHeld()) { setError(t('compose.scheduleSend.errors.notHeld')); return; }
    if (sending || sendingRef.current) return;
    if (!skipAttachWarn && (attachments.length || fwdAttachments.length || scheduledAttachments.length)) {
      setScheduleQuestion({ kind: 'unscheduleAttachments' });
      return;
    }
    const { accountId, aliasId } = resolveFrom(fromValue);
    if (!accountId) { setError(t('compose.selectAccount')); return; }
    sendingRef.current = true;
    setSending(true);
    setError('');
    try {
      const result = await api.saveDraft({
        accountId,
        ...(aliasId ? { aliasId } : {}),
        ...draftFields(snapshotRef.current()),
        fromScheduled: { id: scheduledEdit.id, editToken: hold.token() },
      });
      hold.settle();
      if (!closeIfStillOpen()) return;
      useStore.getState().invalidateReplyDrafts();
      if (result?.scheduledRemoved === false) {
        addNotification({ type: 'error', title: subject || t('common.noSubject'), body: t('compose.scheduleSend.edit.unscheduleKept'), allowWrap: true, persistent: true });
      } else {
        addNotification({ title: t('compose.scheduleSend.edit.unscheduled'), body: subject || t('common.noSubject') });
      }
    } catch (err) {
      setError(err.message);
      sendingRef.current = false;
      setSending(false);
    }
  };

  // Whether releasing the message now would send it at once: it was scheduled when the hold was
  // taken, and its time has passed since.
  const dueWhileHeldRef = useRef(null);
  dueWhileHeldRef.current = () => Boolean(holdRef.current?.isHeld() && statusBeforeRef.current === 'scheduled'
    && scheduledAt && new Date(scheduledAt).getTime() <= Date.now());

  // Edit mode: take the hold, keep it while the composer is open, and hand the message back when
  // it closes without saving (unmount) or the page goes away. Started after the commit, so a mount
  // React throws away at once (StrictMode) never sends a request.
  useEffect(() => {
    if (!scheduledEdit) return undefined;
    let live = true;
    const hold = createEditHold(scheduledEdit, {
      api: api.scheduled,
      onLost: (err) => { if (!live) return; setHoldReady(false); setError(scheduleErrorText(err, t)); },
      isDue: () => Boolean(scheduledEdit.sendAt) && new Date(scheduledEdit.sendAt).getTime() <= Date.now() + DUE_MARGIN_MS,
    });
    holdRef.current = hold;
    const starting = setTimeout(async () => {
      const r = await hold.start();
      if (!live) return;
      if (r.ok) {
        statusBeforeRef.current = r.statusBefore;
        setHoldReady(true);
      } else if (!r.closed) {
        setError(scheduleErrorText(r.error, t));
        // Open in another window (a stale tab, another device): the user may edit it here instead.
        if (r.error?.code === 'held_elsewhere') setScheduleQuestion({ kind: 'heldElsewhere' });
      }
    }, 0);
    // A scheduled message that fell due while open would go out the moment it is released, so a
    // tab that goes away (or a composer replaced) does not release it: the server pauses it when
    // the lease lapses (edit_abandoned), and it is never sent without the user confirming it
    // (design 2.3). Closing asks first, and Keep paused releases it paused.
    const leave = (options) => { if (dueWhileHeldRef.current()) hold.settle(); else hold.release(options); };
    const onPageHide = () => leave({ unloading: true });
    window.addEventListener('pagehide', onPageHide);
    // A change to this message elsewhere (another window took it over, deleted or sent it), or the
    // page seen again after a while away, is checked at once rather than at the next renewal.
    const onChanged = (e) => { if (e.detail?.id === scheduledEdit.id) hold.check(); };
    const onVisible = () => { if (document.visibilityState === 'visible') hold.check(); };
    window.addEventListener('mailflow:scheduled_changed', onChanged);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      clearTimeout(starting);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('mailflow:scheduled_changed', onChanged);
      document.removeEventListener('visibilitychange', onVisible);
      leave();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- one hold per mounted composer

  const snapshotRef = useRef(null);
  const saveRef = useRef(null);
  const unsupportedRef = useRef(null);
  const switchBlockRef = useRef(null);
  const composeSwitchRef = useRef(null);
  const draftSaveListenersRef = useRef(new Set());
  const initialSavedSnapshotRef = useRef(null);
  const editorBaselineReadyRef = useRef(false);
  const sendingRef = useRef(false);
  const sendWaitingRef = useRef(false);
  if (!composeSwitchRef.current) {
    composeSwitchRef.current = createComposeSwitch({
      snapshot: () => snapshotRef.current(),
      save: value => saveRef.current(value),
      unsupported: () => unsupportedRef.current(),
      unsaved: () => unsavedRestoreRef.current,
    });
  }
  const isDirty = () => composeSwitchRef.current.isDirty();
  snapshotRef.current = () => ({
    fromValue,
    to: [...toChips, ...parseChips(toInput)],
    cc: withNewChips([...ccChips, ...parseChips(ccInput)], pendingCopies(toInput, ccInput, bccInput).cc),
    bcc: withNewChips([...bccChips, ...parseChips(bccInput)], pendingCopies(toInput, ccInput, bccInput).bcc),
    subject,
    body: plaintextEmail ? body : htmlMode ? htmlSource : editor?.isEmpty ? '' : editor?.getHTML() ?? '',
    bodyIsHtml: !plaintextEmail,
    quotedBody,
    quotedBodyHtml: quotedHtmlRef.current?.innerHTML || quotedBodyHtml || '',
    // Off is saved as an empty signature, so toggling counts as an edit and is autosaved.
    editedSignature: !signatureEnabled ? '' : plaintextEmail ? plainSig : signatureContentRef.current,
    attachments: attachments.map(a => a.name),
    forwardedAttachments: fwdAttachments.map(a => `${a.messageId}:${a.part}`),
    scheduledAttachments: scheduledAttachments.map(a => a.index),
    // A scheduled message keeps its priority, so changing only that is an edit to save. Drafts do
    // not store one, so for them it would only cost a save.
    ...(scheduledEdit ? { priority } : {}),
  });
  unsupportedRef.current = () => sendingRef.current || attachments.length > 0 || fwdAttachments.length > 0
    || Boolean(composeData?.unresolvedExternalAttachments);
  switchBlockRef.current = () => attachments.length > 0
    || (fwdAttachments.length > 0 && !composeData?.externalAttachments?.length);
  // A snapshot's fields as /draft takes them.
  const draftFields = value => ({
    to: value.to, cc: value.cc, bcc: value.bcc, subject: value.subject,
    // Images shown through MailFlow's proxy are saved as the email's own references.
    body: value.bodyIsHtml ? unproxyImages(value.body) : value.body, bodyIsHtml: value.bodyIsHtml,
    ...(composeData?.inReplyTo ? { inReplyTo: composeData.inReplyTo } : {}),
    ...(composeData?.references ? { references: composeData.references } : {}),
    ...(value.quotedBody ? { quotedBody: value.quotedBody } : {}),
    ...(value.bodyIsHtml && value.quotedBodyHtml ? { quotedBodyHtml: unproxyImages(value.quotedBodyHtml) } : {}),
    ...(value.editedSignature || fromSignature != null || composeData?.signature !== undefined
      ? { editedSignature: value.bodyIsHtml ? unproxyImages(value.editedSignature) : value.editedSignature } : {}),
  });
  saveRef.current = async value => {
    if (useStore.getState().user?.id !== composeOwner) return false;
    // A scheduled message being edited is never copied to Drafts (design 2.3); Unschedule is the
    // one way there.
    if (scheduledEdit) return false;
    if (discardedRef.current) return false;
    const { accountId, aliasId } = resolveFrom(value.fromValue || fromValue);
    if (unsupportedSenderRef.current) { setError(t("compose.unsupportedDraftFrom", { defaultValue: "Choose a configured sender before saving or sending this draft.", email: composeData?.unsupportedFrom })); return false; }
    if (!accountId) { setError(t('compose.selectAccount')); return false; }
    setSavingDraft(true);
    setError('');
    try {
      const pointer = draftPointerRef.current;
      const result = await api.saveDraft({
        accountId,
        includeIdentity: true,
        ...(aliasId ? { aliasId } : {}),
        ...draftFields(value),
        ...(pointer.uid != null && pointer.folder != null ? { existingUid: pointer.uid, existingFolder: pointer.folder, existingAccountId: pointer.accountId } : {}),
      });
      if (useStore.getState().user?.id !== composeOwner) return false;
      if (result.uid != null) {
        draftPointerRef.current = { uid: result.uid, folder: result.folder, accountId };
        setDraftUid(result.uid);
        // Put away for the lock screen, the composer's state is restore data (buildRestoreData),
        // held by lockCompose rather than composeData.
        const latest = useStore.getState();
        const restored = latest.composeData?.restored || latest.lockCompose?.session === composeSession;
        updateComposePersistedKey(composeSession, `${accountId}:${result.folder}:${result.uid}:${result.messageId || ""}:${composeData?.draftUidValidity || ""}`,
          restored ? { draftUid: result.uid, draftFolder: result.folder, draftAccountId: accountId } : {});
      }
      unsavedRestoreRef.current = false;
      const before = useStore.getState().replyDraftRevision;
      useStore.getState().invalidateReplyDrafts();
      for (const onDraftSaved of draftSaveListenersRef.current)
        onDraftSaved({ before, after: useStore.getState().replyDraftRevision, session: composeSession });
      return true;
    } catch (err) {
      setError(err.message);
      console.error('Save draft failed:', err.message);
      return false;
    } finally {
      setSavingDraft(false);
    }
  };

  useEffect(() => {
    // TipTap mounts asynchronously. Seed the saved body from the opening draft so its
    // initial null editor cannot make an untouched draft look dirty.
    initialSavedSnapshotRef.current = { ...snapshotRef.current(), body: composeData?.body || '' };
    composeSwitchRef.current.markSaved(initialSavedSnapshotRef.current);
    const prepare = async ({ onDraftSaved } = {}) => {
      if (sendingRef.current || sendWaitingRef.current) return false;
      if (scheduledEdit && composeSwitchRef.current.isDirty()) {
        setError(t('compose.scheduleSend.edit.switchBlocked'));
        return false;
      }
      // Uploaded files and ordinary forwarded files live only in this composer, even
      // after a text-only draft save. An external saved draft can be left untouched.
      if (switchBlockRef.current()) {
        setError(t('compose.draftHasAttachments'));
        return false;
      }
      if (onDraftSaved) draftSaveListenersRef.current.add(onDraftSaved);
      try {
        const ok = await composeSwitchRef.current.prepare();
        if (sendingRef.current || sendWaitingRef.current) return false;
        if (!ok && unsupportedRef.current() && !sendingRef.current)
          setError(t('compose.draftHasAttachments'));
        return ok;
      } finally { draftSaveListenersRef.current.delete(onDraftSaved); }
    };
    setPrepareComposeSwitch(prepare);
    return () => {
      if (useStore.getState().prepareComposeSwitch === prepare) setPrepareComposeSwitch(null);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- one controller per mounted composer

  useLayoutEffect(() => {
    if (draftPointerRef.current.uid == null && initialSavedSnapshotRef.current) {
      initialSavedSnapshotRef.current.fromValue = fromValue;
      composeSwitchRef.current.markSaved(initialSavedSnapshotRef.current);
    }
  }, [fromValue]);

  // A mailbox default applied automatically is no more an edit than the From change behind it.
  useLayoutEffect(() => {
    if (!signatureAutoChangedRef.current) return;
    signatureAutoChangedRef.current = false;
    if (draftPointerRef.current.uid == null && initialSavedSnapshotRef.current) {
      initialSavedSnapshotRef.current.editedSignature = snapshotRef.current().editedSignature;
      composeSwitchRef.current.markSaved(initialSavedSnapshotRef.current);
    }
  }, [signatureEnabled]);

  useEffect(() => {
    if (plaintextEmail || !editor || editorBaselineReadyRef.current) return;
    editorBaselineReadyRef.current = true;
    // TipTap can normalize opening HTML. Only normalize the saved body; retain the opening
    // snapshot of every other field so edits made while the editor mounted stay dirty.
    if (!bodyEditedRef.current && !composeSwitchRef.current.isSaving()) {
      composeSwitchRef.current.markSaved({ ...initialSavedSnapshotRef.current,
        body: editor.isEmpty ? '' : editor.getHTML() });
    }
  }, [editor, plaintextEmail]);

  const doSaveDraft = async ({ closeAfter = false, silent = false, once = false } = {}) => {
    if (scheduledEdit) return false;
    if (unsupportedSenderRef.current) { if (!silent) setError(t('compose.unsupportedDraftFrom', { defaultValue: 'Choose a configured sender before saving or sending this draft.' })); return false; }
    if (composeData?.unresolvedExternalAttachments
      || (composeData?.externalAttachments?.length && fwdAttachments.length)) {
      if (!silent) setError(t('compose.draftHasAttachments'));
      return false;
    }
    const ok = await composeSwitchRef.current.save({ force: !silent, allowUnsupported: true, once });
    if (!ok) {
      if (!silent && unsupportedRef.current()) setError(t('compose.draftHasAttachments'));
      return false;
    }
    if (closeAfter) {
      const active = useStore.getState();
      if (active.composing && active.composeSession === composeSession) closeCompose();
    }
    else if (!silent) addNotification({ title: t('compose.draftSaved'), body: subject || t('common.noSubject') });
    return true;
  };

  // ── Draft safety net (#413) ──────────────────────────────────────────────────────────
  // Compose state is component-local and the modal is mounted conditionally, so a refresh
  // drops everything typed. The close path is already guarded by isDirty() and the discard
  // sheet; refresh and navigation simply were not covered.
  //
  // An interval is used rather than a state-keyed debounce because the rich-text editor has
  // no onUpdate handler, so typing in the body never changes React state and could not drive
  // one. Reading through a ref is still correct: isDirty() reads the body live off the editor
  // instance and the rest from refs, so a closure captured at the last render sees current
  // content. Recipients and subject are ordinary state, so they re-render and refresh the ref.
  const autosaveRef = useRef(null);
  // Synchronous in-flight flag. savingDraft is React state and only refreshes after commit,
  // so on its own it leaves a window where a manual save and a timer tick could both append.
  const autosaveInFlightRef = useRef(false);
  // Updated after commit rather than during render, so a render React discards can never
  // leave a stale snapshot behind for the timer to act on.
  useEffect(() => {
    autosaveRef.current = { isDirty, doSaveDraft, sending, savingDraft, fromValue, resolveFrom,
      dialogOpen: showCloseDialog || showDiscardSheet || showAttachWarnForDraft };
  });

  // Every edit outside the rich-text editor (subject, recipients, attachments, the plaintext
  // body) goes through state, so a render marks the edit time. Skips the mount render so an
  // untouched composer is not immediately considered "just edited".
  const mountedRef = useRef(false);
  useEffect(() => {
    if (!mountedRef.current) { mountedRef.current = true; return; }
    lastEditAtRef.current = Date.now();
  }, [subject, toChips, ccChips, bccChips, toInput, ccInput, bccInput, body, htmlSource,
      attachments, fwdAttachments, plaintextEmail, htmlMode]);

  // Single save path shared by the timer and the tab-hidden handler, so the guards can never
  // drift apart between the two triggers.
  const runAutosave = useCallback(async () => {
    try {
      // Turned off in Settings (#810): read at each trigger, so the change reaches a message
      // already open. Save draft, saving on close and a switch to another message still save.
      if (!useStore.getState().autosaveDrafts) return;
      const s = autosaveRef.current;
      if (!s) return;
      const ok = shouldAutosave({
        dirty: s.isDirty(),
        hasAccount: Boolean(s.resolveFrom(s.fromValue).accountId),
        sending: s.sending,
        savingDraft: s.savingDraft,
        inFlight: autosaveInFlightRef.current,
        dialogOpen: s.dialogOpen,
      });
      if (!ok) return;
      autosaveInFlightRef.current = true;
      try {
        // Deliberately doSaveDraft rather than handleSaveDraft: the latter raises the
        // attachment dialog, which must never appear unprompted. Attachments are not carried
        // by drafts either way, and preserving the text still beats losing everything.
        // One write: what is typed meanwhile waits for the next tick that isAutosaveDue allows,
        // rather than being saved the moment this save finishes (#810).
        if (await s.doSaveDraft({ silent: true, once: true })) lastSaveAtRef.current = Date.now();
      } finally {
        autosaveInFlightRef.current = false;
      }
    } catch (err) {
      // Runs on a timer and on tab-hide, so an unguarded throw would recur. Skip and retry.
      console.error('Draft autosave failed:', err?.message || err);
    }
  }, []);

  useEffect(() => {
    const id = setInterval(() => {
      if (!isAutosaveDue({
        now: Date.now(),
        lastEditAt: lastEditAtRef.current,
        lastSaveAt: lastSaveAtRef.current,
        idleMs: AUTOSAVE_IDLE_MS,
        minGapMs: AUTOSAVE_MIN_GAP_MS,
        maxMs: AUTOSAVE_MAX_MS,
      })) return;
      runAutosave();
    }, AUTOSAVE_TICK_MS);
    return () => clearInterval(id);
  }, [runAutosave]);

  // Save when the tab is hidden. This is where the risk actually appears: people switch away
  // and only then refresh or close, so it catches the common case at the moment it matters
  // rather than on a clock. Not a substitute for the timer, since a hidden tab may be frozen
  // before the request completes, and it deliberately ignores the idle rule.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return;
      runAutosave();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [runAutosave]);

  // Ask the browser to confirm before a refresh or navigation discards unsaved changes.
  // Modern browsers ignore custom text, so this only opts into the native prompt.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!autosaveRef.current?.isDirty() && !switchBlockRef.current?.()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const handleSaveDraft = (closeAfter = false) => {
    if ((attachments.length > 0 || fwdAttachments.length > 0) && !showAttachWarnForDraft) {
      setAttachWarnDraftCloseAfter(closeAfter);
      setShowAttachWarnForDraft(true);
      return;
    }
    setShowAttachWarnForDraft(false);
    doSaveDraft({ closeAfter });
  };

  // Keep paused: the message is released paused (pause_reason 'user'), so it does not go out the
  // moment it is handed back, and goes on with Resume in the Scheduled view.
  const keepPaused = async () => {
    const hold = holdRef.current;
    // A second click while the release is out is not a lost hold.
    if (sending || sendingRef.current) return;
    if (!hold?.isHeld()) { closeCompose(); return; }
    sendingRef.current = true;
    setSending(true);
    try {
      await hold.handBack({ keepPaused: true });
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      // Still held (a failed request) it can be tried again; a hold the server says is gone has
      // nothing left to release.
      if (!hold.isHeld()) setHoldReady(false);
      setError(scheduleErrorText(err, t));
      return;
    }
    setHoldReady(false);
    if (!closeIfStillOpen()) return;
    addNotification({ title: t('compose.scheduleSend.edit.keptPaused'), body: subject || t('common.noSubject'), onAction: () => openScheduledView(useStore) });
  };

  // "Edit here instead": takes the hold from the window that has it. That one finds out at its
  // next renewal or save (hold_lost), keeping its text to copy.
  const takeOver = async () => {
    const hold = holdRef.current;
    if (!hold) return;
    setError('');
    const r = await hold.start({ takeover: true });
    if (r.ok) {
      statusBeforeRef.current = r.statusBefore;
      setHoldReady(true);
    } else if (!r.closed) {
      setError(scheduleErrorText(r.error, t));
    }
  };

  // Closing a scheduled message without saving. One that fell due while open asks first (design
  // 2.3): Send now, Pick a new time, or Keep paused. `discarded` drops Pick a new time, which would
  // save the edits just discarded.
  const closeScheduled = ({ discarded = false } = {}) => {
    if (dueWhileHeldRef.current()) setScheduleQuestion({ kind: 'due', discarded });
    else closeCompose();
  };

  const handleClose = () => {
    // A scheduled message: closing releases it (the hold effect), after asking about changes.
    if (scheduledEdit) {
      if (isDirty()) setScheduleQuestion({ kind: 'closeEdit' });
      else closeScheduled();
      return;
    }
    setCloseDialogMode('close');
    // Something unsaved: ask. Nothing to save closes, a draft reopened from Drafts and left as it
    // was included: it stays in Drafts unchanged. It used to ask here too, with only Discard and
    // Keep editing on offer, so the only ways out were deleting it or not closing (#868). Deleting
    // stays on the Discard button.
    if (isDirty() || switchBlockRef.current()) {
      setShowCloseDialog(true);
    } else {
      closeCompose();
    }
  };

  // Delete whatever this composer saved to Drafts, then close (#573). An autosave still running
  // would create or replace the draft after the delete and leave it behind, so new saves are
  // refused first and the running one is awaited; the newest pointer then names the draft. A
  // failed delete keeps the composer open with an error rather than closing as if it worked.
  const discardDraft = async () => {
    if (discardedRef.current) return;
    discardedRef.current = true;
    setDiscarding(true);
    await composeSwitchRef.current?.waitForIdle?.();
    const { uid, folder, accountId } = draftPointerRef.current;
    if (uid != null && folder != null && accountId) {
      try {
        await api.deleteDraft(accountId, uid, folder);
      } catch {
        discardedRef.current = false;
        setDiscarding(false);
        setError(t('compose.discardFailed'));
        return;
      }
      useStore.getState().invalidateReplyDrafts();
      // Drafts kept the row until reloaded by hand (#880): take it out now, then reload the list,
      // which the server already answers without it.
      const { messages, removeMessage } = useStore.getState();
      // uid is a bigint, so list rows carry it as a string; the pointer may hold a number.
      messages.filter(m => m.account_id === accountId && m.folder === folder && String(m.uid) === String(uid))
        .forEach(m => removeMessage(m.id));
      window.dispatchEvent(new CustomEvent('mailflow:refresh'));
    }
    const active = useStore.getState();
    if (active.composing && active.composeSession === composeSession) closeCompose();
  };

  // The Discard button: nothing typed and nothing saved closes straight away; otherwise confirm.
  const hasSavedDraft = () => draftPointerRef.current.uid != null;
  const requestDiscard = (sheet) => {
    if (!isDirty() && !switchBlockRef.current() && !hasSavedDraft()) { closeCompose(); return; }
    setCloseDialogMode('discard');
    if (sheet) setShowDiscardSheet(true); else setShowCloseDialog(true);
  };

  const renderSignatureEditor = () => plaintextEmail ? (
    <textarea
      value={plainSig}
      onChange={e => setPlainSig(e.target.value)}
      style={{
        width: '100%', fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6,
        background: 'transparent', border: 'none', outline: 'none', resize: 'none',
        fontFamily: 'var(--font-sans, DM Sans, sans-serif)', boxSizing: 'border-box',
      }}
    />
  ) : (
    <div
      ref={attachSignatureEditor}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      onInput={() => {
        signatureContentRef.current = signatureRef.current?.innerHTML || '';
        setHasRichSignature(Boolean(signatureContentRef.current));
      }}
      onPaste={pasteWithoutPageColors}
      style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6, outline: 'none' }}
    />
  );

  // Signature on/off for this message (#555), shown only when there is a signature to turn on.
  const renderSignatureToggle = () => ((plaintextEmail ? plainSig : hasRichSignature) ? (
    <button type="button"
      title={t('compose.insertSignature')}
      aria-label={t('compose.insertSignature')}
      aria-pressed={signatureEnabled}
      disabled={sending}
      onMouseDown={e => e.preventDefault()}
      onClick={() => { signatureToggledRef.current = true; setSignatureEnabled(on => !on); }}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        padding: isMobile ? '6px 4px' : '3px 6px', border: 'none', borderRadius: 4,
        background: signatureEnabled ? 'var(--bg-hover)' : 'none',
        color: signatureEnabled ? 'var(--accent)' : 'var(--text-secondary)',
        cursor: sending ? 'default' : 'pointer', flex: isMobile ? 1 : undefined,
        WebkitTapHighlightColor: 'transparent',
      }}>
      <svg width={isMobile ? 16 : 13} height={isMobile ? 16 : 13} viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
        <path d="M6 16c2-6 3-8 4-8s-2 8 0 8c1 0 2-4 3-4s0 3 2 3l3-1" />
      </svg>
    </button>
  ) : null);

  const composerPluginContext = {
    editor, sessionId: composeSession, disabled: sending || (!!scheduledEdit && !holdReady), htmlMode, plaintextEmail, isMobile,
    captureSelection: () => {
      const target = plaintextEmail ? textareaRef.current : htmlMode ? sourceTextareaRef.current : null;
      return target ? { mode: plaintextEmail ? 'plain' : 'source', value: target.value, from: target.selectionStart, to: target.selectionEnd }
        : { mode: 'rich', bookmark: editor?.state.selection.getBookmark() };
    },
    getRecipients: ({ committedOnly = false } = {}) => committedOnly ? toChips : [...toChips, ...parseChips(toInput)],
    getSubject: () => subject,
    getBody: () => plaintextEmail ? body : htmlMode ? htmlSource : editor?.getHTML() || '',
    transformContent: ({ text, html, subject: transformSubject }) => {
      if (sending || (scheduledEdit && !holdReady) || useStore.getState().composeSession !== composeSession || useStore.getState().user?.id !== composeOwner) return;
      let changed = false;
      if (plaintextEmail) {
        const next = text(body);
        if (next !== body) { setBody(next); changed = true; }
      } else if (htmlMode) {
        const next = html(htmlSource);
        if (next !== htmlSource) { setHtmlSource(next); changed = true; }
      } else if (editor && !editor.isDestroyed) {
        const replacements = [];
        editor.state.doc.descendants((node, pos) => {
          if (!node.isText) return;
          const next = text(node.text);
          if (next !== node.text) replacements.push({ pos, size: node.nodeSize, next });
        });
        if (replacements.length) {
          const tr = closeHistory(editor.state.tr);
          // Replace from the end so positions and the user's selection keep mapping correctly.
          replacements.reverse().forEach(({ pos, size, next }) => tr.insertText(next, pos, pos + size));
          editor.view.dispatch(tr);
          changed = true;
        }
      }
      const nextSubject = transformSubject(subject);
      if (nextSubject !== subject) { setSubject(nextSubject); changed = true; }
      if (changed) { bodyEditedRef.current = true; lastEditAtRef.current = Date.now(); }
    },
    getContent: (selection) => {
      const container = document.createElement('div');
      if (plaintextEmail || htmlMode) {
        const value = plaintextEmail ? body : htmlSource;
        const text = selection?.from !== selection?.to ? value.slice(selection.from, selection.to) : value;
        if (htmlMode) return DOMPurify.sanitize(text);
        container.textContent = text;
        return container.innerHTML.replace(/\n/g, '<br>');
      }
      if (!editor || editor.isDestroyed) return '';
      const { from, to } = editor.state.selection;
      if (from === to) return editor.getHTML();
      container.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(editor.state.doc.slice(from, to).content));
      return container.innerHTML;
    },
    insertContent: (htmlContent, selection, { subject: insertedSubject = '' } = {}) => {
      if (sending || (scheduledEdit && !holdReady) || useStore.getState().composeSession !== composeSession || useStore.getState().user?.id !== composeOwner) return;
      const html = DOMPurify.sanitize(htmlContent || '');
      const insertText = (value, text, mode) => {
        const from = selection?.mode === mode && selection.value === value ? selection.from : value.length;
        const to = selection?.mode === mode && selection.value === value ? selection.to : value.length;
        return value.slice(0, from) + text + value.slice(to);
      };
      if (plaintextEmail) {
        const element = document.createElement('div');
        element.innerHTML = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n');
        setBody(value => insertText(value, element.textContent.replace(/\n$/, ''), 'plain'));
      } else if (htmlMode) setHtmlSource(value => insertText(value, html, 'source'));
      else {
        if (!editor || editor.isDestroyed) return;
        const chain = editor.chain().focus();
        if (selection?.mode === 'rich' && selection.bookmark) {
          chain.command(({ tr }) => {
            try { tr.setSelection(selection.bookmark.resolve(tr.doc)); }
            catch { /* The current caret remains the fallback if the document changed. */ }
            return true;
          });
        }
        chain.insertContent(html).run();
      }
      if (insertedSubject) setSubject(current => current.trim() ? current : insertedSubject);
      bodyEditedRef.current = true; lastEditAtRef.current = Date.now();
    },
  };
  const toggleHtmlSource = () => {
    if (!htmlMode) { setHtmlSource(editor?.getHTML() ?? ''); setHtmlMode(true); }
    else { editor?.commands.setContent(htmlSource, false); setHtmlMode(false); }
  };
  const renderComposerContextMenu = () => (
    <ComposerContextMenu enabled={composerContextMenuEnabled} editor={editor} plain={plaintextEmail} htmlMode={htmlMode} disabled={sending}
      textTargetRef={htmlMode ? sourceTextareaRef : textareaRef}
      onTool={setContextToolRequest}
      onAttach={() => fileInputRef.current?.click()} onImage={() => imageInputRef.current?.click()}
      onPasteImage={insertImageIntoEditor}
      signatureAvailable={!!(plaintextEmail ? plainSig : hasRichSignature)} signatureEnabled={signatureEnabled}
      onSignature={() => { signatureToggledRef.current = true; setSignatureEnabled(on => !on); }}
      onToggleHtml={toggleHtmlSource} aiEnabled={!!(aiStatus?.enabled && aiStatus?.features?.compose)} onAiAction={handleAiAction}
      onError={message => addNotification({ type: 'error', title: message })}
    />
  );

  const modeLabel = isReply
    ? (replyAll ? t('compose.replyAll') : t('compose.reply'))
    : isForward ? t('compose.forward') : t('compose.newMessage');

  // Reply and Reply All rebuild Cc and Bcc, so the automatic addresses are worked out again for
  // the new mode instead of filtered, which keeps the result independent of click order (#491).
  const replyTypeRecipients = (all) => {
    const next = replyTypeFields({
      all,
      originalTo: parseChips(composeData?.originalFrom || composeData?.to),
      allRecipients: parseChips(composeData?.allRecipients || []),
      fields: { to: toChips, cc: ccChips, bcc: bccChips },
      auto: autoRef.current,
    });
    autoRef.current = { ...next.auto, accountId: autoRef.current.accountId };
    return next;
  };

  // The close prompt offers Save only when closing with unsaved edits; the Discard button's
  // confirmation never does.
  const closeAsks = closeDialogMode === 'close' && isDirty();
  // The same trash glyph as the message menus' Delete.
  const trashIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
      <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a1 1 0 011-1h4a1 1 0 011 1v2"/>
    </svg>
  );
  // The phone header's discard and priority buttons: 27 px wide, their icon and padding, and as
  // tall as the header's touch targets.
  const headerIconSize = { minHeight: 44, flexShrink: 0 };
  const sendSpinner = (
    <div style={{
      width: 14, height: 14, borderRadius: '50%',
      border: '2px solid rgba(255,255,255,0.35)', borderTopColor: 'white',
      animation: 'spin 0.7s linear infinite', flexShrink: 0,
    }} />
  );
  const sendIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="22" y1="2" x2="11" y2="13"/>
      <polygon points="22 2 15 22 11 13 2 9 22 2"/>
    </svg>
  );

  // Send later and Update: what can go now, and what scheduling shows over the composer.
  const noRecipients = toChips.length === 0 && parseChips(toInput).length === 0;
  const sendDisabled = sending || noRecipients || Boolean(scheduledEdit && !holdReady);
  const sendLabel = scheduledEdit ? t('compose.scheduleSend.edit.update') : t('compose.send');
  const closeQuestion = () => setScheduleQuestion(null);
  // The server's question about a message that may already have gone out (confirm_uncertain) or
  // one a restored backup paused (confirm_restored), in the words of what the user was doing:
  // sending it now, or scheduling it again (Update).
  const confirmQuestion = (() => {
    if (scheduleQuestion?.kind !== 'confirm') return null;
    const uncertain = scheduleQuestion.code === 'confirm_uncertain';
    return {
      title: scheduleQuestion.sendNow
        ? t(uncertain ? 'scheduled.confirm.uncertainTitle' : 'scheduled.confirm.restoredTitle')
        : t('compose.scheduleSend.confirm.title'),
      body: t(uncertain ? 'scheduled.confirm.uncertainBody' : 'scheduled.confirm.restoredBody'),
      go: scheduleQuestion.sendNow
        ? t(uncertain ? 'scheduled.actions.sendAnyway' : 'scheduled.confirm.restoredGo')
        : t('compose.scheduleSend.confirm.go'),
    };
  })();
  const sendLaterDue = scheduleQuestion?.kind === 'due' ? (
    <ComposeQuestion
      mobile={isMobile}
      title={t('compose.scheduleSend.edit.dueTitle', { when: formatSendAt(scheduledAt) })}
      body={t('compose.scheduleSend.edit.dueBody')}
      onCancel={closeQuestion}
      actions={[
        { label: t('compose.scheduleSend.edit.sendNow'), kind: 'primary', onClick: () => { const { discarded } = scheduleQuestion; closeQuestion(); handleSendNow({ stored: discarded }); } },
        ...(scheduleQuestion.discarded ? [] : [{
          label: t('compose.scheduleSend.edit.pickNewTime'), kind: 'plain',
          onClick: () => { closeQuestion(); setSendLaterView('times'); setSendLaterOpen(true); },
        }]),
        { label: t('compose.scheduleSend.edit.keepPaused'), kind: 'plain', focus: true, onClick: () => { closeQuestion(); keepPaused(); } },
      ]}
    />
  ) : null;
  const scheduleOverlays = (
    <>
      {isMobile && sendLaterOpen && (
        <SendLaterSheet
          onClose={() => setSendLaterOpen(false)}
          onPick={at => handleSchedule(at)}
          editing={Boolean(scheduledEdit)}
          onUnschedule={() => handleUnschedule()}
          onSendNow={() => handleSendNow()}
          initialView={sendLaterView}
          returnFocusRef={sendLaterBtnRef}
          busy={sending}
        />
      )}
      {scheduleQuestion?.kind === 'confirm' && (
        <ComposeQuestion
          mobile={isMobile}
          title={confirmQuestion.title}
          body={confirmQuestion.body}
          onCancel={closeQuestion}
          actions={[
            { label: confirmQuestion.go, kind: 'primary', onClick: () => { const { retry } = scheduleQuestion; closeQuestion(); retry(); } },
            { label: t('common.cancel'), kind: 'plain', focus: true, onClick: closeQuestion },
          ]}
        />
      )}
      {scheduleQuestion?.kind === 'unscheduleAttachments' && (
        <ComposeQuestion
          mobile={isMobile}
          title={t('compose.scheduleSend.edit.unscheduleTitle')}
          body={t('compose.draftHasAttachments')}
          onCancel={closeQuestion}
          actions={[
            { label: t('compose.scheduleSend.edit.unscheduleGo'), kind: 'primary', onClick: () => { closeQuestion(); handleUnschedule({ skipAttachWarn: true }); } },
            { label: t('compose.closeDraft.keepEditing'), kind: 'plain', focus: true, onClick: closeQuestion },
          ]}
        />
      )}
      {sendLaterDue}
      {scheduleQuestion?.kind === 'heldElsewhere' && (
        <ComposeQuestion
          mobile={isMobile}
          title={t('compose.scheduleSend.errors.heldElsewhere')}
          body={t('compose.scheduleSend.edit.heldElsewhereBody')}
          onCancel={closeQuestion}
          actions={[
            { label: t('compose.scheduleSend.edit.takeOver'), kind: 'primary', onClick: () => { closeQuestion(); takeOver(); } },
            { label: t('compose.scheduleSend.edit.close'), kind: 'plain', onClick: () => { closeQuestion(); closeCompose(); } },
          ]}
        />
      )}
      {scheduleQuestion?.kind === 'closeEdit' && (
        <ComposeQuestion
          mobile={isMobile}
          title={t('compose.scheduleSend.edit.closeTitle')}
          onCancel={closeQuestion}
          actions={[
            { label: t('compose.scheduleSend.edit.saveChanges'), kind: 'primary', onClick: () => { closeQuestion(); handleUpdate(); } },
            { label: t('compose.scheduleSend.edit.discardChanges'), kind: 'danger', onClick: () => { closeQuestion(); closeScheduled({ discarded: true }); } },
            { label: t('compose.closeDraft.keepEditing'), kind: 'plain', onClick: closeQuestion },
          ]}
        />
      )}
    </>
  );
  const scheduledStrip = scheduledEdit && scheduledAt ? (
    <ScheduledStrip sendAt={scheduledAt} mobile={isMobile} onChange={() => { setSendLaterView('times'); setSendLaterOpen(true); }} />
  ) : null;
  const scheduledChips = scheduledAttachments.length > 0 ? (
    <AttachmentChips
      attachments={scheduledAttachments.map(a => ({ name: a.filename, size: a.size }))}
      onRemove={i => setScheduledAttachments(prev => prev.filter((_, j) => j !== i))}
      mobile={isMobile}
    />
  ) : null;

  // ── Mobile full-screen compose ──────────────────────────────────────────────
  if (isMobile) {
    const switchToReply = () => {
      const next = replyTypeRecipients(false);
      setToChips(next.to);
      setToInput(''); setCcChips(next.cc); setCcInput(''); setShowCc(next.cc.length > 0);
      setBccChips(next.bcc); setBccInput(''); setShowBcc(next.bcc.length > 0);
      setReplyAll(false);
      setShowReplyType(false);
    };
    const switchToReplyAll = () => {
      const next = replyTypeRecipients(true);
      setToChips(next.to);
      setToInput('');
      if (parseChips(composeData?.allRecipients || []).length) setCcInput('');
      setCcChips(next.cc); if (next.cc.length) setShowCc(true);
      setBccChips(next.bcc); if (next.bcc.length) setShowBcc(true);
      setReplyAll(true);
      setShowReplyType(false);
    };

    const fieldStyle = {
      display: 'flex', alignItems: 'center',
      borderBottom: '1px solid var(--border-subtle)',
      padding: '0 16px', flexShrink: 0,
    };
    const labelStyle = {
      fontSize: 13, color: 'var(--text-tertiary)',
      width: 60, flexShrink: 0,
    };
    const mobileInputStyle = {
      flex: 1, padding: '12px 0',
      background: 'transparent', border: 'none',
      color: 'var(--text-primary)', fontSize: 16,
      outline: 'none', width: '100%',
    };

    return (
      <>
      <PluginSlot name="compose-observers" ctx={composerPluginContext} />
      <div style={{
        position: 'fixed', inset: 0, zIndex: 1999,
        background: 'rgba(0,0,0,0.25)',
        animation: 'backdrop-enter var(--motion-fast) var(--ease-standard) both',
      }} />
      <div
        ref={composePanelRef}
        onKeyDown={handleKeyDown}
        {...dropHandlers}
        style={{
          position: 'fixed', top: 0, left: 0, right: 0,
          height: viewportHeight,
          paddingTop: 'var(--sat)',
          background: 'var(--bg-secondary)',
          zIndex: 2000,
          display: 'flex', flexDirection: 'column',
          animation: 'sheet-enter var(--motion-normal) var(--ease-emphasized) both',
        }}
      >
        <input ref={fileInputRef} type="file" multiple onChange={handleFileSelect} style={{ display: 'none' }} />
        {dropOverlay}
        <input ref={imageInputRef} type="file" accept="image/*" onChange={e => { const f = e.target.files?.[0]; if (f) insertImageIntoEditor(f); e.target.value = ''; }} style={{ display: 'none' }} />
        {renderComposerContextMenu()}
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center',
          padding: '10px 14px', flexShrink: 0,
          borderBottom: '1px solid var(--border-subtle)',
        }}>
          <button
            onClick={() => {
              if (scheduledEdit) { handleClose(); return; }
              // As handleClose: an untouched reopened draft closes and stays in Drafts (#868).
              if (isDirty() || switchBlockRef.current()) {
                setCloseDialogMode('close');
                setShowDiscardSheet(true);
              } else {
                closeCompose();
              }
            }}
            style={{
              background: 'none', border: 'none',
              color: 'var(--accent)', fontSize: 16,
              cursor: 'pointer', padding: '4px 0', minWidth: 0,
              WebkitTapHighlightColor: 'transparent',
              // Gives way only once nothing else can (see below), with an ellipsis.
              flexShrink: 0.01, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}
          >
            {t('common.cancel')}
          </button>
          {/* A narrow phone at a larger font size (MailApp scales the layout) has no room for
              everything: the title gives way first, then the icon buttons down to 28 px, then
              Cancel. The group's own minimum is its buttons' minimums and Send's label, so Send
              never leaves the screen. Too narrow to say more than a letter, the title is hidden
              (compose-phone-title in index.css), though still read out, rather than cut to "N…". */}
          <span className="compose-phone-title" style={{ flex: 1, minWidth: 0, padding: '0 6px' }}>
            <span style={{
              display: 'block', textAlign: 'center',
              fontSize: 16, fontWeight: 600, color: 'var(--text-primary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {modeLabel}
            </span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2, justifyContent: 'flex-end' }}>
            {!scheduledEdit && (
            <button
              onClick={() => requestDiscard(true)}
              disabled={discarding}
              aria-label={t('compose.discard')}
              title={t('compose.discard')}
              style={{
                background: 'none', border: 'none', padding: '4px 6px',
                cursor: discarding ? 'default' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--text-tertiary)',
                WebkitTapHighlightColor: 'transparent',
                ...headerIconSize,
              }}
            >
              {trashIcon}
            </button>
            )}
            <button
              onClick={() => setShowPrioritySheet(true)}
              aria-label={t('compose.priority')}
              style={{
                background: 'none', border: 'none', padding: '4px 6px',
                cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: priority === 'high' ? 'var(--red)' : priority === 'low' ? '#4dabf7' : 'var(--text-tertiary)',
                WebkitTapHighlightColor: 'transparent',
                ...headerIconSize,
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/>
                <line x1="4" y1="22" x2="4" y2="15" stroke="currentColor" strokeWidth="2" fill="none"/>
              </svg>
            </button>
            <button
              ref={sendLaterBtnRef}
              type="button"
              onClick={() => { setSendLaterView('root'); setSendLaterOpen(true); }}
              disabled={sendDisabled}
              aria-label={scheduledEdit ? t('compose.scheduleSend.edit.options') : t('compose.scheduleSend.title')}
              aria-haspopup="dialog"
              aria-expanded={sendLaterOpen}
              data-send-later=""
              style={{
                // A basis, not a width: a set width would count in full in the group's minimum.
                background: 'none', border: 'none', padding: 0, flex: '0 1 44px', height: 44, minWidth: 28,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: sendDisabled ? 'var(--text-tertiary)' : 'var(--accent)',
                cursor: sendDisabled ? 'default' : 'pointer',
                WebkitTapHighlightColor: 'transparent',
              }}
            >
              <SendLaterIcon size={20} />
            </button>
            <button
              onClick={() => handleSend()}
              disabled={sendDisabled}
              style={{
                background: 'none', border: 'none',
                color: sendDisabled ? 'var(--text-tertiary)' : 'var(--accent)',
                fontSize: 16, fontWeight: 600,
                cursor: sendDisabled ? 'default' : 'pointer',
                padding: '4px 0', minHeight: 44, flexShrink: 0, whiteSpace: 'nowrap',
                WebkitTapHighlightColor: 'transparent',
                transition: 'color 0.15s',
              }}
            >
              {sending ? sendSpinner : sendLabel}
            </button>
          </div>
        </div>

        {scheduledStrip}

        {/* Reply/Reply All toggle */}
        {isReply && (
          <div style={{
            display: 'flex',
            borderBottom: '1px solid var(--border-subtle)',
            flexShrink: 0,
          }}>
            {[
              { label: t('compose.reply'), active: !replyAll, onTap: switchToReply },
              { label: t('compose.replyAll'), active: replyAll, onTap: switchToReplyAll },
            ].map(({ label, active, onTap }) => (
              <button
                key={label}
                onClick={onTap}
                style={{
                  flex: 1, padding: '9px 0',
                  background: 'none', border: 'none',
                  borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
                  color: active ? 'var(--accent)' : 'var(--text-tertiary)',
                  fontSize: 13, fontWeight: active ? 600 : 400,
                  cursor: 'pointer',
                  WebkitTapHighlightColor: 'transparent',
                  transition: 'color 0.15s, border-color 0.15s',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Scrollable fields + body */}
        <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          {/* From */}
          <div style={fieldStyle}>
            <span style={labelStyle}>{t('compose.from')}</span>
            <select
              value={fromValue}
              onChange={e => chooseFrom(e.target.value)}
              style={{ ...mobileInputStyle, cursor: 'pointer' }}
            >
              {unsupportedSenderRef.current && <option value="" disabled>{t('compose.selectAccount')}</option>}
              {accounts.map(a => {
                const aliases = a.aliases || [];
                const displayName = a.sender_name || a.name;
                if (!aliases.length) {
                  return (
                    <option key={a.id} value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                      {displayName} &lt;{a.email_address}&gt;
                    </option>
                  );
                }
                return (
                  <optgroup key={a.id} label={a.name} style={{ background: 'var(--bg-tertiary)' }}>
                    <option value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                      {displayName} &lt;{a.email_address}&gt;
                    </option>
                    {aliases.map(alias => (
                      <option key={alias.id} value={`alias:${alias.id}:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                        {alias.name} &lt;{alias.email}&gt;
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
          </div>

          {/* To */}
          <div style={fieldStyle}>
            <span style={labelStyle}>{t('compose.to')}</span>
            <ChipInput
              chips={toChips} onChipsChange={setToChips}
              value={toInput} onChange={setToInput}
              placeholder={t('compose.toPh')}
              autoFocus={initialFocus === 'to'}
              inputStyle={mobileInputStyle}
              getSuggestions={getSuggestions}
              onCopies={addCopies}
              containerStyle={{ padding: 0 }}
            />
            {(!showCc || !showBcc) && (
              <button
                ref={ccBccMenuBtnRef}
                onClick={() => {
                  const r = ccBccMenuBtnRef.current?.getBoundingClientRect();
                  if (r) setCcBccMenuPos({ top: r.bottom + 4, right: window.innerWidth - r.right });
                  setShowCcBccMenu(m => !m);
                }}
                style={{
                  background: 'none', border: 'none', padding: '10px 0 10px 8px',
                  cursor: 'pointer', color: 'var(--text-tertiary)', flexShrink: 0,
                  display: 'flex', alignItems: 'center',
                  WebkitTapHighlightColor: 'transparent',
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polyline points="6 9 12 15 18 9"/>
                </svg>
              </button>
            )}
          </div>

          {/* Cc */}
          {showCc && (
            <div style={fieldStyle}>
              <span style={labelStyle}>{t('compose.cc')}</span>
              <ChipInput
                chips={ccChips} onChipsChange={setCcChips}
                value={ccInput} onChange={setCcInput}
                placeholder={t('compose.ccPh')}
                inputRef={ccInputRef}
                inputStyle={mobileInputStyle}
                getSuggestions={getSuggestions}
                onCopies={addCopies}
                containerStyle={{ padding: 0 }}
              />
            </div>
          )}

          {/* Bcc */}
          {showBcc && (
            <div style={fieldStyle}>
              <span style={labelStyle}>{t('compose.bcc')}</span>
              <ChipInput
                chips={bccChips} onChipsChange={setBccChips}
                value={bccInput} onChange={setBccInput}
                placeholder={t('compose.bccPh')}
                inputRef={bccInputRef}
                inputStyle={mobileInputStyle}
                getSuggestions={getSuggestions}
                onCopies={addCopies}
                containerStyle={{ padding: 0 }}
              />
            </div>
          )}

          {/* Subject */}
          <div style={fieldStyle}>
            <span style={labelStyle}>{t('compose.subject')}</span>
            <input
              type="text" value={subject} onChange={e => setSubject(e.target.value)}
              placeholder={t('compose.subjectPh')}
              style={mobileInputStyle}
            />
          </div>

          {/* Body */}
          {/* Plain text has no toolbar on a phone: a strip for attaching and the signature toggle. */}
          {plaintextEmail && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '4px 10px', borderBottom: '1px solid var(--border-subtle)' }}>
              <button type="button" title={t('compose.toolbar.attachFile')} aria-label={t('compose.toolbar.attachFile')}
                onClick={() => fileInputRef.current?.click()}
                style={{ background: 'none', border: 'none', borderRadius: 4, padding: '6px 4px', color: 'var(--text-secondary)',
                  cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, WebkitTapHighlightColor: 'transparent' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
                </svg>
              </button>
              {renderSignatureToggle()}
              <PluginSlot name="compose-actions" ctx={composerPluginContext} />
            </div>
          )}
          {plaintextEmail ? (
            <textarea
              ref={textareaRef}
              value={body}
              onChange={e => setBody(e.target.value)}
              placeholder={t('compose.bodyPh')}
              autoFocus={initialFocus === 'editor'}
              style={{
                flex: 1, minHeight: 200,
                padding: '14px 16px',
                background: 'transparent', border: 'none',
                color: 'var(--text-primary)', fontSize: 16, lineHeight: 1.7,
                resize: 'none', outline: 'none',
                fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                boxSizing: 'border-box', whiteSpace: 'pre-wrap',
              }}
            />
          ) : (
            <div className="tiptap-compose" style={{ flex: '1 0 auto', minHeight: 200, display: 'flex', flexDirection: 'column' }}>
              <RichToolbar editor={editor} onAttach={() => fileInputRef.current?.click()}
                pluginContext={composerPluginContext}
                contextToolRequest={contextToolRequest}
                onContextToolHandled={setContextToolRequest}
                signatureControl={renderSignatureToggle()}
                htmlMode={htmlMode}
                onToggleHtml={() => {
                  if (!htmlMode) { setHtmlSource(editor?.getHTML() ?? ''); setHtmlMode(true); }
                  else { editor?.commands.setContent(htmlSource, false); setHtmlMode(false); }
                }}
                isMobile
                aiEnabled={!htmlMode && aiStatus?.enabled && aiStatus?.features?.compose}
                aiReplyEnabled={aiReplyEnabled}
                onAiAction={handleAiAction}
                aiPanelOpen={!!aiPanel}
              />
              {aiPanel && !htmlMode && (
                <ComposeAiPanel
                  mobile
                  panel={aiPanel}
                  onInstructionChange={instruction => setAiPanel(p => p ? { ...p, instruction } : p)}
                  onGenerate={generateReply}
                  onApply={applyAiText}
                  onClose={closeAiPanel}
                />
              )}
              {htmlMode ? (
                <textarea
                  ref={sourceTextareaRef}
                  value={htmlSource}
                  onChange={e => setHtmlSource(e.target.value)}
                  spellCheck={false}
                  style={{
                    flex: 1, minHeight: 200, padding: '12px 14px',
                    background: 'var(--bg-secondary)', border: 'none',
                    color: 'var(--text-primary)', fontSize: 12, lineHeight: 1.6,
                    fontFamily: 'monospace', resize: 'none', outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              ) : (
                <EditorContent editor={editor} />
              )}
            </div>
          )}

          {/* Signature */}
          {signatureEnabled && (plaintextEmail ? plainSig : hasRichSignature) && (
            <div style={{ padding: '0 16px 12px' }}>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', margin: '8px 0 6px', userSelect: 'none' }}>
                -- signature
              </div>
              {renderSignatureEditor()}
            </div>
          )}

          {/* Quoted body */}
          {(quotedBody || quotedBodyHtml) && (
            !plaintextEmail && quotedBodyHtml ? (
              <div
                ref={quotedHtmlRef}
                contentEditable
                suppressContentEditableWarning
                spellCheck={false}
                onPaste={pasteWithoutPageColors}
                style={{
                  padding: '10px 16px', borderTop: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.6,
                  outline: 'none', minHeight: 80, overflowY: 'auto',
                }}
              />
            ) : (
              <textarea
                value={quotedBody}
                onChange={e => setQuotedBody(e.target.value)}
                style={{
                  width: '100%', minHeight: 120,
                  padding: '10px 16px',
                  background: 'transparent',
                  border: 'none', borderTop: '1px solid var(--border-subtle)',
                  color: 'var(--text-tertiary)', fontSize: 13, lineHeight: 1.6,
                  resize: 'none', outline: 'none',
                  fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                  boxSizing: 'border-box', whiteSpace: 'pre-wrap',
                }}
              />
            )
          )}

          {fwdAttachments.length > 0 && (
            <AttachmentChips attachments={fwdAttachments.map(a => ({ name: a.filename, size: a.size }))} onRemove={i => setFwdAttachments(prev => prev.filter((_, j) => j !== i))} mobile />
          )}
          {attachments.length > 0 && (
            <AttachmentChips attachments={attachments} onRemove={i => setAttachments(prev => prev.filter((_, j) => j !== i))} mobile />
          )}
          {scheduledChips}

          {/* Error */}
          {error && (
            <div style={{
              padding: '10px 16px', flexShrink: 0,
              fontSize: 13, color: 'var(--red)',
            }}>
              {error}
            </div>
          )}

          {/* Bottom safe area spacer */}
          <div style={{ height: 'var(--sab)', flexShrink: 0 }} />
        </div>
      </div>

      {/* Cc/Bcc dropdown */}
      {showCcBccMenu && ccBccMenuPos && (
        <>
          <div onClick={() => { setShowCcBccMenu(false); setCcBccMenuPos(null); }} style={{ position: 'fixed', inset: 0, zIndex: 2050 }} />
          <div style={{
            position: 'fixed', top: descale(ccBccMenuPos.top, uiScale), right: descale(ccBccMenuPos.right, uiScale),
            zIndex: 2051,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 10, overflow: 'hidden', boxShadow: 'var(--shadow-popover)',
            minWidth: 110,
          }}>
            {!showCc && (
              <button
                onClick={() => { setShowCcBccMenu(false); setCcBccMenuPos(null); openCc(); }}
                style={{ width: '100%', padding: '13px 18px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-primary)', fontSize: 15, cursor: 'pointer', borderBottom: !showBcc ? '1px solid var(--border-subtle)' : 'none', WebkitTapHighlightColor: 'transparent' }}
              >
                {t('compose.cc')}
              </button>
            )}
            {!showBcc && (
              <button
                onClick={() => { setShowCcBccMenu(false); setCcBccMenuPos(null); openBcc(); }}
                style={{ width: '100%', padding: '13px 18px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-primary)', fontSize: 15, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
              >
                {t('compose.bcc')}
              </button>
            )}
          </div>
        </>
      )}

      {/* Discard/save-draft confirmation sheet */}
      {showDiscardSheet && (
        <>
          <div
            onClick={() => setShowDiscardSheet(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {closeAsks ? t('compose.closeDraft.title') : t('compose.discardDraft.title')}
            </div>
            {closeAsks && (
              <button
                onClick={() => { setShowDiscardSheet(false); handleSaveDraft(true); }}
                disabled={savingDraft}
                style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
              >
                {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
              </button>
            )}
            <button
              onClick={() => { setShowDiscardSheet(false); discardDraft(); }}
              disabled={discarding}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--red)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {closeAsks ? t('compose.closeDraft.discard') : t('compose.discardDraft.discard')}
            </button>
            <button
              onClick={() => setShowDiscardSheet(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {closeAsks ? t('compose.closeDraft.keepEditing') : t('compose.discardDraft.keepEditing')}
            </button>
          </div>
        </>
      )}

      {/* Draft attachment warning sheet */}
      {showAttachWarnForDraft && (
        <>
          <div onClick={() => setShowAttachWarnForDraft(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
          <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: '16px 16px 0 0', paddingBottom: 'calc(var(--sab) + 8px)', boxShadow: 'var(--shadow-modal)', animation: 'sheet-enter 0.22s var(--ease-emphasized) both' }}>
            <div style={{ padding: '16px 20px 4px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.saveDraft')}
            </div>
            <div style={{ padding: '10px 20px 12px', fontSize: 13, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.draftHasAttachments')}
            </div>
            <button
              onClick={() => { setShowAttachWarnForDraft(false); doSaveDraft({ closeAfter: attachWarnDraftCloseAfter }); }}
              disabled={savingDraft}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
            </button>
            <button
              onClick={() => setShowAttachWarnForDraft(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.closeDraft.keepEditing')}
            </button>
          </div>
        </>
      )}

      {/* Empty subject warning sheet */}
      {showEmptySubjectWarn && (
        <>
          <div
            onClick={() => setShowEmptySubjectWarn(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.emptySubject.title')}
            </div>
            <button
              onClick={() => { setShowEmptySubjectWarn(false); continueAfterWarning({ skipSubjectWarn: true }); }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {warnSchedules ? t('compose.scheduleSend.scheduleAnyway') : t('compose.emptySubject.sendAnyway')}
            </button>
            <button
              onClick={() => setShowEmptySubjectWarn(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.emptySubject.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Forgotten attachment warning sheet */}
      {showForgottenAttachWarn && (
        <>
          <div
            onClick={() => setShowForgottenAttachWarn(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 4px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.forgottenAttachment.title')}
            </div>
            <div style={{ padding: '10px 20px 12px', fontSize: 13, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.forgottenAttachment.body')}
            </div>
            <button
              onClick={() => { setShowForgottenAttachWarn(false); continueAfterWarning({ skipSubjectWarn: true, skipAttachWarn: true }); }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {warnSchedules ? t('compose.scheduleSend.scheduleAnyway') : t('compose.forgottenAttachment.sendAnyway')}
            </button>
            <button
              onClick={() => setShowForgottenAttachWarn(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.forgottenAttachment.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Priority picker sheet */}
      {showPrioritySheet && (
        <>
          <div onClick={() => setShowPrioritySheet(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
          <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: '16px 16px 0 0', paddingBottom: 'calc(var(--sab) + 8px)', boxShadow: 'var(--shadow-modal)', animation: 'sheet-enter 0.22s var(--ease-emphasized) both' }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.priority')}
            </div>
            {[
              { value: 'high', label: t('compose.priorityHigh'), color: 'var(--red)' },
              { value: 'normal', label: t('compose.priorityNormal'), color: 'var(--text-primary)' },
              { value: 'low', label: t('compose.priorityLow'), color: '#4dabf7' },
            ].map(({ value, label, color }) => (
              <button key={value}
                onClick={() => { setPriority(value); setShowPrioritySheet(false); }}
                style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: priority === value ? 'var(--accent)' : color, fontSize: 16, fontWeight: priority === value ? 600 : 400, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', WebkitTapHighlightColor: 'transparent' }}>
                {label}
                {priority === value && (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                )}
              </button>
            ))}
            <button onClick={() => setShowPrioritySheet(false)} style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}>
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}
      {scheduleOverlays}
      </>
    );
  }

  // ── Desktop compose ─────────────────────────────────────────────────────────

  const inputStyle = {
    width: '100%', padding: '8px 12px',
    background: 'var(--bg-tertiary)', border: 'none',
    borderBottom: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)', fontSize: 13,
    outline: 'none',
  };

  if (minimized) {
    return (
      <div
        onClick={() => setMinimized(false)}
        style={{
          position: 'fixed', bottom: 0, right: 24,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderBottom: 'none', borderRadius: '8px 8px 0 0',
          padding: '10px 16px', cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 10,
          color: 'var(--text-primary)', fontSize: 13, fontWeight: 500,
          boxShadow: 'var(--shadow-soft)', zIndex: 1000,
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2">
          <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
          <polyline points="22,6 12,13 2,6"/>
        </svg>
        {subject || modeLabel}
      </div>
    );
  }

  return (
    <>
      <PluginSlot name="compose-observers" ctx={composerPluginContext} />
      {maximized && (
        <div
          onClick={() => setMaximized(false)}
          style={{
            position: 'fixed', inset: 0, zIndex: 999,
            background: 'rgba(0,0,0,0.35)',
            backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)',
          }}
        />
      )}
    <div
      ref={composeWindowRef}
      className="compose-window"
      onKeyDown={handleKeyDown}
      {...dropHandlers}
      style={maximized ? {
        position: 'fixed', top: 28, left: 28, right: 28, bottom: 28,
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 12, boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
      } : pos ? {
        position: 'fixed', top: pos.y, left: pos.x,
        width: customSize?.width || 540,
        ...(customSize?.height ? { height: customSize.height } : { maxHeight: descaleCss('75vh') }),
        maxWidth: 'calc(100vw - 16px)',
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 10, boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
      } : {
        position: 'fixed', bottom: 0, right: 24,
        width: customSize?.width || 540, maxWidth: 'calc(100vw - 48px)',
        ...(customSize?.height ? { height: customSize.height } : { maxHeight: descaleCss('75vh') }),
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 10,
        boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
        animation: 'compose-enter var(--motion-normal) var(--ease-emphasized) backwards',
      }}
    >
      <input ref={fileInputRef} type="file" multiple onChange={handleFileSelect} style={{ display: 'none' }} />
      {dropOverlay}
      <input ref={imageInputRef} type="file" accept="image/*" onChange={e => { const f = e.target.files?.[0]; if (f) insertImageIntoEditor(f); e.target.value = ''; }} style={{ display: 'none' }} />
      {renderComposerContextMenu()}
      {/* Title bar */}
      <div
        onPointerDown={handleTitleDragStart}
        style={{
          padding: '10px 14px', display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)',
          flexShrink: 0, cursor: maximized ? 'default' : 'grab',
        }}
      >
        {isReply ? (
          <div ref={replyTypeRef} style={{ position: 'relative' }}>
            <button
              onClick={() => setShowReplyType(!showReplyType)}
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                background: 'none', border: 'none', padding: '2px 6px',
                color: 'var(--text-primary)', cursor: 'pointer',
                fontSize: 13, fontWeight: 500, borderRadius: 5,
              }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-tertiary)'}
              onMouseLeave={e => e.currentTarget.style.background = 'none'}
            >
              {replyAll ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/>
                  <path d="M22 18v-2a4 4 0 00-4-4H7"/>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/>
                </svg>
              )}
              {replyAll ? t('compose.replyAll') : t('compose.reply')}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="6 9 12 15 18 9"/>
              </svg>
            </button>

            {showReplyType && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, marginTop: 4,
                background: 'var(--bg-elevated)', border: '1px solid var(--border)',
                borderRadius: 8, overflow: 'hidden', zIndex: 10,
                boxShadow: '0 4px 20px rgba(0,0,0,0.3)', minWidth: 160,
              }}>
                <DropItem
                  icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/></svg>}
                  label={t('compose.reply')}
                  active={!replyAll}
                  onClick={() => {
                    const next = replyTypeRecipients(false);
                    setToChips(next.to);
                    setToInput(''); setCcChips(next.cc); setCcInput(''); setShowCc(next.cc.length > 0);
                    setBccChips(next.bcc); setBccInput(''); setShowBcc(next.bcc.length > 0);
                    setReplyAll(false);
                    setShowReplyType(false);
                  }}
                />
                <DropItem
                  icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 00-4-4H7"/></svg>}
                  label={t('compose.replyAll')}
                  active={replyAll}
                  onClick={() => {
                    const next = replyTypeRecipients(true);
                    setToChips(next.to);
                    setToInput('');
                    if (parseChips(composeData?.allRecipients || []).length) setCcInput('');
                    setCcChips(next.cc); if (next.cc.length) setShowCc(true);
                    setBccChips(next.bcc); if (next.bcc.length) setShowBcc(true);
                    setReplyAll(true);
                    setShowReplyType(false);
                  }}
                />
              </div>
            )}
          </div>
        ) : (
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
            {modeLabel}
          </span>
        )}

        <div style={{ display: 'flex', gap: 4 }}>
          <TitleBtn onClick={() => setMinimized(true)} title={t('compose.toolbar.minimize')}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
          </TitleBtn>
          <TitleBtn onClick={() => setMaximized(m => !m)} title={maximized ? t('compose.toolbar.restore') : t('compose.toolbar.maximize')}>
            {maximized ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/>
                <line x1="10" y1="14" x2="3" y2="21"/><line x1="21" y1="3" x2="14" y2="10"/>
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
                <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
              </svg>
            )}
          </TitleBtn>
          <TitleBtn onClick={handleClose} danger title={t('compose.toolbar.close')}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </TitleBtn>
        </div>
      </div>

      {scheduledStrip}

      {/* Fields — fixed height, not scrollable so toolbar dropdowns aren't clipped */}
      <div style={{ flexShrink: 0 }}>
        {/* From */}
        <div style={{ display: 'flex', alignItems: 'center', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontSize: 12, color: 'var(--text-tertiary)', width: 52, flexShrink: 0 }}>{t('compose.from')}</span>
          <select
            value={fromValue}
            onChange={e => chooseFrom(e.target.value)}
            style={{ flex: 1, padding: '8px 4px', background: 'transparent', border: 'none', color: 'var(--text-primary)', fontSize: 13, outline: 'none', cursor: 'pointer' }}
          >
            {unsupportedSenderRef.current && <option value="" disabled>{t('compose.selectAccount')}</option>}
            {accounts.map(a => {
              const aliases = a.aliases || [];
              const displayName = a.sender_name || a.name;
              if (!aliases.length) {
                return (
                  <option key={a.id} value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                    {displayName} &lt;{a.email_address}&gt;
                  </option>
                );
              }
              return (
                <optgroup key={a.id} label={a.name} style={{ background: 'var(--bg-tertiary)' }}>
                  <option value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                    {displayName} &lt;{a.email_address}&gt;
                  </option>
                  {aliases.map(alias => (
                    <option key={alias.id} value={`alias:${alias.id}:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                      {alias.name} &lt;{alias.email}&gt;
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
        </div>

        {/* To */}
        <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontSize: 12, color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.to')}</span>
          <ChipInput
            chips={toChips} onChipsChange={setToChips}
            value={toInput} onChange={setToInput}
            placeholder={t('compose.toPh')}
            autoFocus={initialFocus === 'to'}
            inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
            getSuggestions={getSuggestions}
            onCopies={addCopies}
          />
          {(!showCc || !showBcc) && (
            <div className="compose-ccbcc-quickadd" style={{ display: 'flex', flexShrink: 0 }}>
              {!showCc && (
                <button onClick={openCc} style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', fontSize: 11, padding: '9px 0 4px 6px' }}>
                  {t('compose.cc')}
                </button>
              )}
              {!showBcc && (
                <button onClick={openBcc} style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', fontSize: 11, padding: '9px 0 4px 6px' }}>
                  {t('compose.bcc')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Cc */}
        {showCc && (
          <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.cc')}</span>
            <ChipInput
              chips={ccChips} onChipsChange={setCcChips}
              value={ccInput} onChange={setCcInput}
              placeholder={t('compose.ccPh')}
              inputRef={ccInputRef}
              inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
              getSuggestions={getSuggestions}
              onCopies={addCopies}
            />
          </div>
        )}

        {/* Bcc */}
        {showBcc && (
          <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.bcc')}</span>
            <ChipInput
              chips={bccChips} onChipsChange={setBccChips}
              value={bccInput} onChange={setBccInput}
              placeholder={t('compose.bccPh')}
              inputRef={bccInputRef}
              inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
              getSuggestions={getSuggestions}
              onCopies={addCopies}
            />
          </div>
        )}

        {/* Subject */}
        <div style={{ display: 'flex', alignItems: 'center', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontSize: 12, color: 'var(--text-tertiary)', width: 52, flexShrink: 0 }}>{t('compose.subject')}</span>
          <input
            type="text" value={subject} onChange={e => setSubject(e.target.value)}
            placeholder={t('compose.subject')}
            style={{ flex: 1, ...inputStyle, borderBottom: 'none', padding: '8px 4px' }}
          />
        </div>
      </div>

      {/* Toolbar — sits outside overflow container so dropdowns are never clipped */}
      {!plaintextEmail && <RichToolbar editor={editor} onAttach={() => fileInputRef.current?.click()} onInsertImage={() => imageInputRef.current?.click()}
        pluginContext={composerPluginContext}
        contextToolRequest={contextToolRequest}
        onContextToolHandled={setContextToolRequest}
        signatureControl={renderSignatureToggle()}
        htmlMode={htmlMode}
        onToggleHtml={() => {
          if (!htmlMode) { setHtmlSource(editor?.getHTML() ?? ''); setHtmlMode(true); }
          else { editor?.commands.setContent(htmlSource, false); setHtmlMode(false); }
        }}
        aiEnabled={!htmlMode && aiStatus?.enabled && aiStatus?.features?.compose}
        aiReplyEnabled={aiReplyEnabled}
        onAiAction={handleAiAction}
        aiPanelOpen={!!aiPanel}
      />}
      {aiPanel && !plaintextEmail && !htmlMode && (
        <ComposeAiPanel
          panel={aiPanel}
          onInstructionChange={instruction => setAiPanel(p => p ? { ...p, instruction } : p)}
          onGenerate={generateReply}
          onApply={applyAiText}
          onClose={closeAiPanel}
        />
      )}
      {fwdAttachments.length > 0 && (
        <AttachmentChips attachments={fwdAttachments.map(a => ({ name: a.filename, size: a.size }))} onRemove={i => setFwdAttachments(prev => prev.filter((_, j) => j !== i))} />
      )}
      {attachments.length > 0 && (
        <AttachmentChips attachments={attachments} onRemove={i => setAttachments(prev => prev.filter((_, j) => j !== i))} />
      )}
      {scheduledChips}

      {/* Scrollable body area */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {/* Body */}
        {plaintextEmail ? (
          <textarea
            ref={textareaRef}
            value={body}
            onChange={e => setBody(e.target.value)}
            placeholder={t('compose.bodyPh')}
            autoFocus={initialFocus === 'editor'}
            style={{
              width: '100%', minHeight: isReply || isForward ? 120 : 200,
              padding: '12px 14px',
              background: 'transparent', border: 'none',
              color: 'var(--text-primary)', fontSize: 13, lineHeight: 1.7,
              resize: 'vertical', outline: 'none',
              fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
              boxSizing: 'border-box', whiteSpace: 'pre-wrap',
            }}
          />
        ) : htmlMode ? (
          <textarea
            ref={sourceTextareaRef}
            value={htmlSource}
            onChange={e => setHtmlSource(e.target.value)}
            spellCheck={false}
            style={{
              width: '100%', minHeight: isReply || isForward ? 120 : 200,
              padding: '12px 14px',
              background: 'var(--bg-secondary)', border: 'none',
              color: 'var(--text-primary)', fontSize: 12, lineHeight: 1.6,
              fontFamily: 'monospace', resize: 'vertical', outline: 'none',
              boxSizing: 'border-box',
            }}
          />
        ) : (
          <div className="tiptap-compose" style={{ minHeight: isReply || isForward ? 120 : 200 }}>
            <EditorContent editor={editor} />
          </div>
        )}

        {signatureEnabled && (plaintextEmail ? plainSig : hasRichSignature) ? (
          <div style={{ padding: '0 14px 10px' }}>
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 6, userSelect: 'none' }}>
              -- signature
            </div>
            {renderSignatureEditor()}
          </div>
        ) : null}

        {(quotedBody || quotedBodyHtml) ? (
          !plaintextEmail && quotedBodyHtml ? (
            <div
              ref={quotedHtmlRef}
              contentEditable
              suppressContentEditableWarning
              spellCheck={false}
              onPaste={pasteWithoutPageColors}
              style={{
                width: '100%', minHeight: 120,
                padding: '10px 14px',
                borderTop: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.6,
                outline: 'none', overflowY: 'auto',
                boxSizing: 'border-box',
              }}
            />
          ) : (
            <textarea
              value={quotedBody}
              onChange={e => setQuotedBody(e.target.value)}
              style={{
                width: '100%', minHeight: 120,
                padding: '10px 14px',
                background: 'transparent',
                borderTop: '1px solid var(--border-subtle)', borderBottom: 'none',
                borderLeft: 'none', borderRight: 'none',
                color: 'var(--text-tertiary)', fontSize: 12, lineHeight: 1.6,
                resize: 'vertical', outline: 'none',
                fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                boxSizing: 'border-box', whiteSpace: 'pre-wrap',
              }}
            />
          )
        ) : null}
      </div>

      {/* Footer */}
      <div style={{
        padding: '10px 14px', borderTop: '1px solid var(--border-subtle)',
        display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0,
      }}>
        {/* Split Send button: the chevron opens Send later (design 5.1, 5.4). */}
        <div style={{ position: 'relative', display: 'flex', flexShrink: 0 }}>
          <button
            onClick={() => handleSend()}
            disabled={sendDisabled}
            title={sending ? undefined : scheduledEdit ? undefined : t('compose.sendTooltip')}
            style={{
              padding: '8px 16px 8px 20px', background: 'var(--accent)',
              border: 'none', borderRadius: '7px 0 0 7px', color: 'var(--accent-text)',
              fontSize: 13, fontWeight: 500,
              cursor: sendDisabled ? 'not-allowed' : 'pointer',
              opacity: sendDisabled ? 0.6 : 1,
              display: 'flex', alignItems: 'center', gap: 6,
              transition: 'opacity 0.15s',
            }}
          >
            {sending ? sendSpinner : sendIcon}
            {sending ? (scheduledEdit ? t('compose.scheduleSend.edit.updating') : t('compose.sending')) : sendLabel}
          </button>
          <button
            ref={sendLaterBtnRef}
            type="button"
            onClick={() => { setSendLaterView('root'); setSendLaterOpen(open => !open); }}
            disabled={sendDisabled}
            aria-label={scheduledEdit ? t('compose.scheduleSend.edit.options') : t('compose.scheduleSend.title')}
            title={scheduledEdit ? t('compose.scheduleSend.edit.options') : t('compose.scheduleSend.tooltip')}
            aria-haspopup="menu"
            aria-expanded={sendLaterOpen}
            data-send-later=""
            style={{
              padding: '8px 8px', background: 'var(--accent)',
              border: 'none', borderLeft: '1px solid rgba(255,255,255,0.28)', borderRadius: '0 7px 7px 0',
              color: 'var(--accent-text)', display: 'flex', alignItems: 'center',
              cursor: sendDisabled ? 'not-allowed' : 'pointer',
              opacity: sendDisabled ? 0.6 : 1,
              transition: 'opacity 0.15s',
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </button>
          {sendLaterOpen && (
            <SendLaterMenu
              triggerRef={sendLaterBtnRef}
              onClose={() => setSendLaterOpen(false)}
              onPick={at => handleSchedule(at)}
              editing={Boolean(scheduledEdit)}
              onUnschedule={() => handleUnschedule()}
              onSendNow={() => handleSendNow()}
              initialView={sendLaterView}
              busy={sending}
            />
          )}
        </div>

        {plaintextEmail && (
          <button
            type="button"
            title={t('compose.toolbar.attachFile')}
            onClick={() => fileInputRef.current?.click()}
            style={{
              background: 'none', border: 'none', borderRadius: 5, padding: '4px 8px',
              color: 'var(--text-tertiary)', cursor: 'pointer', display: 'flex', alignItems: 'center',
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
            </svg>
          </button>
        )}
        {plaintextEmail && renderSignatureToggle()}
        {plaintextEmail && <PluginSlot name="compose-actions" ctx={composerPluginContext} />}

        {error && <span style={{ fontSize: 12, color: 'var(--red)', flex: 1 }}>{error}</span>}

        <select
          value={priority}
          onChange={e => setPriority(e.target.value)}
          title={t('compose.priority')}
          style={{
            marginLeft: 'auto',
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
            borderRadius: 4, fontSize: 11, padding: '2px 4px',
            cursor: 'pointer', outline: 'none',
            color: priority === 'high' ? 'var(--red)' : priority === 'low' ? 'var(--text-tertiary)' : 'var(--text-secondary)',
          }}
        >
          <option value="high">{t('compose.priorityHigh')}</option>
          <option value="normal">{t('compose.priorityNormal')}</option>
          <option value="low">{t('compose.priorityLow')}</option>
        </select>

        {!scheduledEdit && (
          <>
            <button
              onClick={() => handleSaveDraft()}
              disabled={savingDraft}
              style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: savingDraft ? 'default' : 'pointer', fontSize: 12, padding: '4px 8px' }}
            >
              {savingDraft ? t('compose.savingDraft') : t('compose.saveDraft')}
            </button>
            <button
              onClick={() => requestDiscard(false)}
              disabled={discarding}
              aria-label={t('compose.discard')}
              title={t('compose.discard')}
              style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: discarding ? 'default' : 'pointer', padding: '4px 6px', display: 'flex', alignItems: 'center' }}
            >
              {trashIcon}
            </button>
          </>
        )}
      </div>

      {!maximized && (
        <div
          onPointerDown={handleResizeDragStart}
          style={{ position: 'absolute', bottom: 0, right: 0, width: 18, height: 18, cursor: 'nwse-resize' }}
        >
          <svg
            width="8" height="8" viewBox="0 0 8 8" fill="none"
            stroke="var(--text-tertiary)" strokeWidth="1.5" strokeLinecap="round"
            style={{ position: 'absolute', bottom: 3, right: 3, display: 'block', opacity: 0.5 }}
          >
            <path d="M7 2L2 7M7 5L5 7"/>
          </svg>
        </div>
      )}
    </div>

    {/* Empty subject warning dialog */}
    {showEmptySubjectWarn && (
      <>
        <div
          onClick={() => setShowEmptySubjectWarn(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 360, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 16 }}>
            {t('compose.emptySubject.title')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowEmptySubjectWarn(false)}
              style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}
            >
              {t('compose.emptySubject.cancel')}
            </button>
            <button
              onClick={() => { setShowEmptySubjectWarn(false); continueAfterWarning({ skipSubjectWarn: true }); }}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {warnSchedules ? t('compose.scheduleSend.scheduleAnyway') : t('compose.emptySubject.sendAnyway')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Forgotten attachment warning dialog */}
    {showForgottenAttachWarn && (
      <>
        <div
          onClick={() => setShowForgottenAttachWarn(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 360, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
            {t('compose.forgottenAttachment.title')}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('compose.forgottenAttachment.body')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowForgottenAttachWarn(false)}
              style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}
            >
              {t('compose.forgottenAttachment.cancel')}
            </button>
            <button
              onClick={() => { setShowForgottenAttachWarn(false); continueAfterWarning({ skipSubjectWarn: true, skipAttachWarn: true }); }}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {warnSchedules ? t('compose.scheduleSend.scheduleAnyway') : t('compose.forgottenAttachment.sendAnyway')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Close / save draft dialog */}
    {showCloseDialog && (
      <>
        <div
          onClick={() => setShowCloseDialog(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 380, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 16 }}>
            {closeAsks ? t('compose.closeDraft.title') : t('compose.discardDraft.title')}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {closeAsks && (
              <button
                onClick={() => { setShowCloseDialog(false); handleSaveDraft(true); }}
                disabled={savingDraft}
                style={{ padding: '8px 16px', background: 'var(--accent)', border: 'none', borderRadius: 7, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer', textAlign: 'center' }}
              >
                {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
              </button>
            )}
            <button
              onClick={() => { setShowCloseDialog(false); discardDraft(); }}
              disabled={discarding}
              style={{ padding: '8px 16px', background: 'none', border: '1px solid var(--border)', borderRadius: 7, color: 'var(--red)', fontSize: 13, cursor: 'pointer', textAlign: 'center' }}
            >
              {closeAsks ? t('compose.closeDraft.discard') : t('compose.discardDraft.discard')}
            </button>
            <button
              onClick={() => setShowCloseDialog(false)}
              style={{ padding: '8px 16px', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer', textAlign: 'center' }}
            >
              {closeAsks ? t('compose.closeDraft.keepEditing') : t('compose.discardDraft.keepEditing')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Desktop draft attachment warning */}
    {showAttachWarnForDraft && (
      <>
        <div onClick={() => setShowAttachWarnForDraft(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
        <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: 12, boxShadow: 'var(--shadow-modal)', minWidth: 280, maxWidth: 380, padding: '20px 24px 16px' }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
            {t('compose.saveDraft')}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('compose.draftHasAttachments')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => setShowAttachWarnForDraft(false)} style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}>
              {t('compose.closeDraft.keepEditing')}
            </button>
            <button
              onClick={() => { setShowAttachWarnForDraft(false); doSaveDraft({ closeAfter: attachWarnDraftCloseAfter }); }}
              disabled={savingDraft}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
            </button>
          </div>
        </div>
      </>
    )}
    {scheduleOverlays}
    </>
  );
}

const COLORS = ['#000000','#444444','#888888','#ffffff','#e03131','#f76707','#f59f00','#2f9e44','#1971c2','#7048e8','#c2255c'];
const FontSize = Extension.create({
  name: 'fontSize',
  addOptions() { return { types: ['textStyle'] }; },
  addGlobalAttributes() {
    return [{
      types: this.options.types,
      attributes: {
        fontSize: {
          default: null,
          parseHTML: el => el.style.fontSize || null,
          renderHTML: attrs => attrs.fontSize ? { style: `font-size: ${attrs.fontSize}` } : {},
        },
      },
    }];
  },
  addCommands() {
    return {
      setFontSize: size => ({ chain }) => chain().setMark('textStyle', { fontSize: size }).run(),
      unsetFontSize: () => ({ chain }) => chain().setMark('textStyle', { fontSize: null }).removeEmptyTextStyle().run(),
    };
  },
});

const DEFAULT_FONT_SIZE = '14px';

// How often an unsaved compose is written back to the Drafts folder. Long enough that a
// normal editing session costs only a handful of IMAP appends, short enough that a refresh
// loses at most this much typing. doSaveDraft replaces the existing draft via existingUid,
// so repeated saves update one message rather than filling Drafts with copies.
// Autosave cadence. The timer only decides *whether* to save; isAutosaveDue owns the rule.
// A save costs two IMAP round trips (APPEND the new draft, delete the previous uid) and
// re-uploads the whole body, so saving during active typing is the expensive case. Saving
// shortly after typing stops gives a far smaller loss window for fewer writes than polling.
const AUTOSAVE_TICK_MS = 5000;   // how often the rule is evaluated
const AUTOSAVE_IDLE_MS = 5000;   // save this long after the last edit
const AUTOSAVE_MIN_GAP_MS = 15000; // floor: never save more often than this
const AUTOSAVE_MAX_MS = 30000;   // never leave a dirty compose unsaved longer than this

const FONT_SIZES = [
  { label: '10', value: '10px' },
  { label: '11', value: '11px' },
  { label: '12', value: '12px' },
  { label: '13', value: '13px' },
  { label: '14', value: '14px' },
  { label: '16', value: '16px' },
  { label: '18', value: '18px' },
  { label: '20', value: '20px' },
  { label: '24', value: '24px' },
  { label: '28', value: '28px' },
  { label: '36', value: '36px' },
];

const FONT_GROUPS = [
  { label: 'Sans-serif', fonts: [
    { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
    { label: 'Calibri', value: 'Calibri, Candara, "Segoe UI", sans-serif' },
    { label: 'Helvetica Neue', value: '"Helvetica Neue", Helvetica, Arial, sans-serif' },
    { label: 'Optima', value: 'Optima, Candara, "Noto Sans", sans-serif' },
    { label: 'Segoe UI', value: '"Segoe UI", system-ui, sans-serif' },
    { label: 'Tahoma', value: 'Tahoma, Geneva, sans-serif' },
    { label: 'Trebuchet MS', value: '"Trebuchet MS", Helvetica, sans-serif' },
    { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  ]},
  { label: 'Serif', fonts: [
    { label: 'Garamond', value: 'Garamond, "Times New Roman", serif' },
    { label: 'Georgia', value: 'Georgia, serif' },
    { label: 'Palatino', value: '"Palatino Linotype", "Book Antiqua", Palatino, serif' },
    { label: 'Times New Roman', value: '"Times New Roman", Times, serif' },
  ]},
  { label: 'Monospace', fonts: [
    { label: 'Consolas', value: 'Consolas, "Courier New", monospace' },
    { label: 'Courier New', value: '"Courier New", Courier, monospace' },
  ]},
  { label: 'Display', fonts: [
    { label: 'Comic Sans MS', value: '"Comic Sans MS", "Comic Sans", cursive' },
    { label: 'Impact', value: 'Impact, Haettenschweiler, "Arial Narrow Bold", sans-serif' },
  ]},
];

// Defined at module level so React never remounts it due to reference change
const TBtn = forwardRef(function TBtn({ active, title, onMouseDown, children }, ref) {
  return (
    <button
      ref={ref}
      title={title}
      onMouseDown={onMouseDown}
      style={{
        background: active ? 'var(--bg-hover)' : 'none',
        border: 'none', borderRadius: 4, padding: '3px 6px',
        color: active ? 'var(--accent)' : 'var(--text-secondary)',
        cursor: 'pointer', fontSize: 12, fontWeight: 600,
        display: 'inline-flex', alignItems: 'center',
      }}
    >
      {children}
    </button>
  );
});

function Sep() {
  return <span style={{ width: 1, background: 'var(--border-subtle)', margin: '2px 4px', alignSelf: 'stretch' }} />;
}

function DirectionIcon({ rtl, size }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M19 3h-8a3.5 3.5 0 0 0 0 7h2"/><line x1="13" y1="3" x2="13" y2="14"/><line x1="17" y1="3" x2="17" y2="14"/>
      <line x1="4" y1="19" x2="20" y2="19"/>
      {rtl ? <polyline points="7 16 4 19 7 22"/> : <polyline points="17 16 20 19 17 22"/>}
    </svg>
  );
}

function ColorMenuSection({ title, colors, activeColor, onColor, onClear, clearLabel, customColorLabel, noColorLabel, showNoColor, showClear = true }) {
  const customInputRef = useRef(null);
  const customColor = /^#[0-9a-f]{6}$/i.test(activeColor || '') ? activeColor : '#000000';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12, color: 'var(--text-primary)', fontWeight: 500 }}>{title}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 18px)', gap: 5 }}>
        {colors.map(c => (
          <button key={`${title}-${c}`} onMouseDown={e => { e.preventDefault(); onColor(c); }}
            title={c}
            style={{
              width: 18, height: 18, borderRadius: 2, background: c,
              border: c === '#ffffff' || c === '#f5f5f5' ? '1px solid var(--border)' : '1px solid transparent',
              cursor: 'pointer', padding: 0,
              outline: activeColor === c ? '2px solid var(--accent)' : 'none', outlineOffset: 1,
            }}>
            {activeColor === c && (
              <span style={{
                display: 'block', width: 10, height: 10, margin: 3,
                border: c === '#000000' || c === '#222222' || c === '#0c343d' || c === '#073763' || c === '#20124d' || c === '#4c1130'
                  ? '2px solid white'
                  : '2px solid #111',
                borderTop: 'none', borderLeft: 'none', transform: 'rotate(45deg)',
              }} />
            )}
          </button>
        ))}
      </div>
      <button onMouseDown={e => { e.preventDefault(); customInputRef.current?.click(); }}
        style={{
          alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--accent)',
          fontSize: 12, padding: '2px 0', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5,
        }}>
        <span style={{ width: 16, height: 16, background: customColor, border: '1px solid var(--border)', display: 'inline-block' }} />
        {customColorLabel}
      </button>
      <input ref={customInputRef} type="color" value={customColor}
        onChange={e => onColor(e.target.value)}
        style={{ position: 'absolute', opacity: 0, pointerEvents: 'none', width: 1, height: 1 }} />
      {showNoColor && (
        <button onMouseDown={e => { e.preventDefault(); onClear(); }}
          title={clearLabel}
          style={{
            alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--accent)',
            fontSize: 12, padding: '0 0 2px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5,
          }}>
          <span style={{
            width: 16, height: 16, border: '1px solid var(--border)', display: 'inline-block',
            background: 'linear-gradient(to bottom right, transparent calc(50% - 1px), #e03131 calc(50% - 1px), #e03131 calc(50% + 1px), transparent calc(50% + 1px))',
          }} />
          {noColorLabel}
        </button>
      )}
      {showClear && !showNoColor && (
        <button onMouseDown={e => { e.preventDefault(); onClear(); }}
          title={clearLabel}
          style={{
            alignSelf: 'flex-start', background: 'none', border: 'none', color: 'var(--accent)',
            fontSize: 12, padding: '0 0 2px', cursor: 'pointer',
          }}>
          {clearLabel}
        </button>
      )}
    </div>
  );
}

// The AI's suggestion above the editor, with Apply and Dismiss once it is ready. For "Reply with
// AI" it also holds the instruction, which stays editable so the reply can be asked for again in
// other words.
function ComposeAiPanel({ panel, mobile = false, onInstructionChange, onGenerate, onApply, onClose }) {
  const { t } = useTranslation();
  const busy = panel.status === 'reading' || panel.status === 'generating';
  const buttonBase = mobile
    ? { fontSize: 13, padding: '8px 18px', borderRadius: 8, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }
    : { fontSize: 12, padding: '5px 14px', borderRadius: 6, cursor: 'pointer' };
  const primary = { ...buttonBase, background: 'var(--accent)', color: 'var(--accent-text)', border: 'none', fontWeight: 500 };
  const secondary = { ...buttonBase, background: 'none', border: '1px solid var(--border)', color: 'var(--text-secondary)' };
  const generate = () => { if (!busy) onGenerate(panel.instruction); };
  const replying = panel.action === 'reply';

  return (
    <div style={{ borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', padding: mobile ? '10px 16px' : '10px 14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
          {replying ? t('compose.toolbar.aiReply') : t('compose.toolbar.aiPanelTitle')}
        </span>
        <button
          onClick={onClose}
          aria-label={t('compose.toolbar.aiDismiss')}
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-tertiary)', fontSize: 16, lineHeight: 1, padding: '0 2px' }}
        >×</button>
      </div>
      {replying && (
        <div style={{ display: 'flex', gap: 8, marginBottom: panel.status === 'input' ? 0 : 8 }}>
          <input
            autoFocus
            value={panel.instruction}
            onChange={e => onInstructionChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); generate(); } }}
            placeholder={t('compose.toolbar.aiReplyPlaceholder')}
            aria-label={t('compose.toolbar.aiReplyInstruction')}
            maxLength={MAX_INSTRUCTION_CHARS}
            style={{
              flex: 1, minWidth: 0, background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
              borderRadius: mobile ? 8 : 6, padding: mobile ? '8px 10px' : '5px 8px',
              color: 'var(--text-primary)', fontSize: mobile ? 16 : 12, outline: 'none',
            }}
          />
          <button onClick={generate} disabled={busy} style={{ ...primary, flexShrink: 0, opacity: busy ? 0.6 : 1, cursor: busy ? 'default' : 'pointer' }}>
            {panel.status === 'input' ? t('compose.toolbar.aiReplyGenerate') : t('message.aiRegenerate')}
          </button>
        </div>
      )}
      {/* Always there, so a screen reader announces each status line as it changes. */}
      <div role="status" aria-live="polite">
        {panel.status === 'reading' && (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('compose.toolbar.aiReplyReading')}</div>
        )}
        {panel.status === 'generating' && !panel.text && (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('compose.toolbar.aiGenerating')}</div>
        )}
        {panel.partial && panel.text && panel.status !== 'error' && (
          <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 6 }}>
            {panel.partial.tooLong
              ? t('compose.toolbar.aiReplyPartial')
              : t('compose.toolbar.aiReplyLeftOut', { count: panel.partial.read })}
          </div>
        )}
      </div>
      {panel.status === 'error' ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--red)' }}>{t('compose.toolbar.aiError', { message: panel.text })}</div>
      ) : panel.text ? (
        <div style={{ fontSize: 13, color: 'var(--text-primary)', whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto', lineHeight: 1.5 }}>
          {panel.text}
        </div>
      ) : null}
      {panel.status === 'done' && (
        <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
          <button onClick={onApply} style={primary}>{t('compose.toolbar.aiApply')}</button>
          <button onClick={onClose} style={secondary}>{t('compose.toolbar.aiDismiss')}</button>
        </div>
      )}
    </div>
  );
}

export function RichToolbar({ editor, onAttach, onInsertImage, signatureControl, htmlMode, onToggleHtml, isMobile, aiEnabled, aiReplyEnabled, onAiAction, aiPanelOpen, pluginContext, extraControls, contextToolRequest, onContextToolHandled }) {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const savedSelectionRef = useRef(null);
  const contextToolActionsRef = useRef(null);
  const handledContextRequestRef = useRef(null);
  const [aiMenuPos, setAiMenuPos] = useState(null);
  const aiBtnRef = useRef(null);
  const aiMenuRef = useRef(null);
  const [typeMenuPos, setTypeMenuPos] = useState(null);
  const [emojiPos, setEmojiPos] = useState(null);
  const emojiPickerRef = useRef(null);
  const [linkPos, setLinkPos] = useState(null);
  const [tablePos, setTablePos] = useState(null);
  const [linkUrl, setLinkUrl] = useState('');
  const typeMenuBtnRef = useRef(null);
  const emojiBtnRef = useRef(null);
  const linkBtnRef = useRef(null);
  const tableBtnRef = useRef(null);
  const tablePopRef = useRef(null);
  const typeMenuRef = useRef(null);
  const emojiPopRef = useRef(null);
  const linkPopRef = useRef(null);
  const linkInputRef = useRef(null);
  const [showMore, setShowMore] = useState(false);

  // Refs on the toolbar rows so we can keep their controls out of the Tab order (#266).
  const desktopBarRef = useRef(null);
  const mobileBarRef = useRef(null);
  const mobileMoreRef = useRef(null);
  const desktopMoreRef = useRef(null);

  // Measure in visual coordinates so font scaling and translated labels are included.
  // Layout effect positions the picker before paint; resizing it or the viewport reclamps it.
  useLayoutEffect(() => {
    if (!tablePos || !tablePopRef.current) return;
    const popup = tablePopRef.current.querySelector('.table-insert-picker');
    if (!popup) return; // The advanced dialog has its own centered layout.
    const clamp = () => {
      const width = popup.getBoundingClientRect().width;
      const anchor = tableBtnRef.current.getBoundingClientRect();
      const left = Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4));
      popup.style.left = `${descale(left, uiScale)}px`;
    };
    clamp();
    const observer = new ResizeObserver(clamp);
    observer.observe(popup);
    window.addEventListener('resize', clamp);
    return () => { observer.disconnect(); window.removeEventListener('resize', clamp); };
  }, [tablePos, uiScale]);

  // Keep every formatting-toolbar control out of the Tab sequence so Tab from the
  // Subject field lands directly in the editor body (#266). Formatting stays reachable
  // by mouse and the standard editor shortcuts (Ctrl/Cmd+B, +I, etc.). Re-applied after
  // each render so conditionally-mounted controls (AI, HTML source, mobile "more") are
  // covered too. The popovers render outside these rows, so their inputs stay focusable.
  useEffect(() => {
    [desktopBarRef, desktopMoreRef, mobileBarRef, mobileMoreRef].forEach(r =>
      r.current?.querySelectorAll('button, select').forEach(el => { el.tabIndex = -1; })
    );
  });

  // Focus the link URL input without triggering a browser scroll — autoFocus
  // causes Chromium/Linux to scroll the viewport when the input is near the
  // right edge, making the compose window appear to shift left.
  useEffect(() => {
    if (linkPos && linkInputRef.current) {
      linkInputRef.current.focus({ preventScroll: true });
    }
  }, [linkPos]);

  useEffect(() => {
    if (!typeMenuPos && !emojiPos && !linkPos && !tablePos && !aiMenuPos) return;
    const handler = (e) => {
      if (typeMenuPos && !typeMenuBtnRef.current?.contains(e.target) && !typeMenuRef.current?.contains(e.target)) setTypeMenuPos(null);
      if (emojiPos && !emojiBtnRef.current?.contains(e.target) && !emojiPopRef.current?.contains(e.target)) setEmojiPos(null);
      if (linkPos && !linkBtnRef.current?.contains(e.target) && !linkPopRef.current?.contains(e.target)) setLinkPos(null);
      if (tablePos && !tableBtnRef.current?.contains(e.target) && !tablePopRef.current?.contains(e.target)) setTablePos(null);
      if (aiMenuPos && aiBtnRef.current && !aiBtnRef.current.contains(e.target) && aiMenuRef.current && !aiMenuRef.current.contains(e.target)) setAiMenuPos(null);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [typeMenuPos, emojiPos, linkPos, tablePos, aiMenuPos]);

  const es = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed ? {
      bold: ed.isActive('bold'),
      superscript: ed.isActive('superscript'),
      subscript: ed.isActive('subscript'),
      italic: ed.isActive('italic'),
      underline: ed.isActive('underline'),
      strike: ed.isActive('strike'),
      bulletList: ed.isActive('bulletList'),
      orderedList: ed.isActive('orderedList'),
      link: ed.isActive('link'),
      alignLeft: ed.isActive({ textAlign: 'left' }) || !ed.isActive({ dir: 'rtl' }) && !ed.isActive({ textAlign: 'center' }) && !ed.isActive({ textAlign: 'right' }) && !ed.isActive({ textAlign: 'justify' }),
      alignCenter: ed.isActive({ textAlign: 'center' }),
      alignRight: ed.isActive({ textAlign: 'right' }) || ed.isActive({ dir: 'rtl' }) && !ed.isActive({ textAlign: 'left' }) && !ed.isActive({ textAlign: 'center' }) && !ed.isActive({ textAlign: 'justify' }),
      directionLtr: ed.isActive({ dir: 'ltr' }),
      directionRtl: ed.isActive({ dir: 'rtl' }),
      color: ed.getAttributes('textStyle').color,
      backgroundColor: ed.getAttributes('textStyle').backgroundColor,
      fontFamily: ed.getAttributes('textStyle').fontFamily,
      fontSize: ed.getAttributes('textStyle').fontSize,
    } : {},
  });

  useEffect(() => {
    if (!editor || !contextToolRequest || handledContextRequestRef.current === contextToolRequest) return;
    handledContextRequestRef.current = contextToolRequest;
    onContextToolHandled?.(null);
    editor.commands.command(({ tr }) => {
      tr.setSelection(Selection.fromJSON(tr.doc, contextToolRequest.selection.toJSON()));
      return true;
    });
    savedSelectionRef.current = contextToolRequest.selection;
    const { x, y } = contextToolRequest;
    const event = { preventDefault() {}, anchorRect: { left: x, right: x, top: y, bottom: y } };
    contextToolActionsRef.current?.[contextToolRequest.action]?.(event);
  }, [editor, contextToolRequest, onContextToolHandled]);

  if (!editor) return null;

  const saveSelection = () => {
    savedSelectionRef.current = editor.state.selection;
  };
  const restoreSelection = chain => chain.command(({ tr }) => {
    const selection = savedSelectionRef.current ?? editor.state.selection;
    tr.setSelection(Selection.fromJSON(tr.doc, selection.toJSON()));
    return true;
  });

  const openTypeMenu = (e) => {
    e.preventDefault();
    if (typeMenuPos) { setTypeMenuPos(null); return; }
    saveSelection();
    const r = e.anchorRect || typeMenuBtnRef.current.getBoundingClientRect();
    const width = isMobile ? Math.min(268, window.innerWidth - 8) : 236;
    const left = Math.max(4, Math.min(r.left, window.innerWidth - width - 4));
    setTypeMenuPos({ top: r.bottom + 4, left, width });
    setEmojiPos(null); setLinkPos(null); setTablePos(null);
  };
  const toggleMore = (e) => {
    e.preventDefault();
    setShowMore(m => !m);
    setTypeMenuPos(null); setEmojiPos(null); setLinkPos(null); setTablePos(null); setAiMenuPos(null);
  };
  const openEmoji = async (e) => {
    e.preventDefault();
    if (emojiPos) { setEmojiPos(null); return; }
    if (!emojiPickerRef.current) {
      const [{ default: Picker }, { default: data }] = await Promise.all([
        import('@emoji-mart/react'),
        import('@emoji-mart/data'),
      ]);
      emojiPickerRef.current = { Picker, data };
    }
    const r = e.anchorRect || emojiBtnRef.current.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 220));
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const pos = spaceBelow >= 420 || spaceBelow >= spaceAbove
      ? { top: r.bottom + 4, left }
      : { bottom: window.innerHeight - r.top + 4, left };
    setEmojiPos(pos);
    setTypeMenuPos(null); setLinkPos(null);
  };
  const openLink = (e) => {
    e.preventDefault();
    if (linkPos) { setLinkPos(null); return; }
    const r = e.anchorRect || linkBtnRef.current.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 300));
    setLinkPos({ top: r.bottom + 4, left });
    setTypeMenuPos(null); setEmojiPos(null);
    setLinkUrl(editor.getAttributes('link').href || '');
  };
  const submitLink = () => {
    if (linkUrl) {
      const href = linkUrl.startsWith('http') ? linkUrl : 'https://' + linkUrl;
      editor.chain().focus().setLink({ href }).run();
      // unsetMark() skips collapsed selections and never touches storedMarks,
      // so we go through the ProseMirror transaction API directly to remove
      // the link mark from storedMarks — otherwise the next typed char is linked.
      const linkMark = editor.schema.marks.link;
      if (linkMark) {
        const tr = editor.state.tr;
        tr.removeStoredMark(linkMark);
        editor.view.dispatch(tr);
      }
    } else {
      editor.chain().focus().unsetLink().run();
    }
    setLinkPos(null);
    setLinkUrl('');
  };

  const openTable = (e, properties = false) => {
    e.preventDefault();
    if (tablePos) { setTablePos(null); return; }
    saveSelection();
    const r = e.anchorRect || tableBtnRef.current.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 234 * uiScale - 4));
    const height = 326 * uiScale;
    const top = window.innerHeight - r.bottom >= height ? r.bottom + 4 : Math.max(4, r.top - height);
    setTablePos({ top, left, properties });
    setTypeMenuPos(null); setEmojiPos(null); setLinkPos(null);
  };

  const applyFontFamily = (family) => {
    const chain = restoreSelection(editor.chain().focus());
    if (family) {
      chain.setFontFamily(family).run();
      localStorage.setItem('mailflow_compose_font_family', family);
    } else {
      chain.unsetFontFamily().run();
      localStorage.removeItem('mailflow_compose_font_family');
    }
  };

  const applyFontSize = (size) => {
    restoreSelection(editor.chain().focus()).setFontSize(size).run();
    localStorage.setItem('mailflow_compose_font_size', size);
  };

  const applyTextColor = (color) => {
    const chain = restoreSelection(editor.chain().focus());
    if (color) chain.setColor(color).run();
    else chain.unsetColor().run();
  };

  const applyBackgroundColor = (color) => {
    const chain = restoreSelection(editor.chain().focus());
    if (color) chain.setBackgroundColor(color).run();
    else chain.unsetBackgroundColor().run();
  };

  const tb = (active, title, onMD, children) => (
    <TBtn key={title} active={active} title={title} onMouseDown={onMD}>{children}</TBtn>
  );

  contextToolActionsRef.current = { font: openTypeMenu, emoji: openEmoji, link: openLink, table: openTable, tableProperties: event => openTable(event, true) };

  const mtb = (active, title, onMD, children) => (
    <button key={title} title={title} onMouseDown={onMD} style={{ background: active ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', color: active ? 'var(--accent)' : 'var(--text-secondary)', cursor: 'pointer', fontSize: 14, fontWeight: 600, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, WebkitTapHighlightColor: 'transparent' }}>{children}</button>
  );

  const moreMenuButton = (
    <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
    <Sep />
    <button type="button" title={t('message.more')} aria-label={t('message.more')}
      aria-expanded={showMore} onMouseDown={toggleMore}
      style={{
        background: showMore ? 'var(--bg-hover)' : htmlMode ? 'var(--accent-dim)' : 'none',
        border: 'none', borderRadius: 4, padding: isMobile ? '6px 10px' : '3px 6px',
        cursor: 'pointer', display: 'inline-flex', alignItems: 'center', flexShrink: 0,
        color: (showMore || htmlMode) ? 'var(--accent)' : 'var(--text-secondary)',
        fontSize: 18, fontWeight: 300, lineHeight: 1, justifyContent: 'center',
        WebkitTapHighlightColor: 'transparent',
      }}>
      +
    </button>
    </div>
  );

  const tableButton = (
    <button ref={tableBtnRef} type="button" title={t('compose.toolbar.insertTable')}
      aria-label={t('compose.toolbar.insertTable')} onMouseDown={openTable}
      style={{
        background: tablePos ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4,
        padding: isMobile ? '6px 10px' : '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
        color: tablePos ? 'var(--accent)' : 'var(--text-secondary)',
      }}>
      <svg width={isMobile ? 16 : 13} height={isMobile ? 16 : 13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="1"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/>
      </svg>
    </button>
  );

  const aiButton = aiEnabled && (
    <button ref={aiBtnRef} type="button" aria-label={t('compose.toolbar.aiAssist')} title={t('compose.toolbar.aiAssist')} onMouseDown={e => {
      e.preventDefault();
      if (aiMenuPos) { setAiMenuPos(null); return; }
      const r = aiBtnRef.current.getBoundingClientRect();
      const left = Math.max(4, Math.min(r.left, window.innerWidth - 160));
      setAiMenuPos({ top: r.bottom + 4, left });
    }} style={{
      background: (aiMenuPos || aiPanelOpen) ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4,
      padding: isMobile ? '6px 10px' : '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
      color: (aiMenuPos || aiPanelOpen) ? 'var(--accent)' : 'var(--text-secondary)',
    }}>
      <svg width={isMobile ? 16 : 13} height={isMobile ? 16 : 13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
        <path d="M5 3v4M19 17v4M3 5h4M17 19h4"/>
      </svg>
    </button>
  );

  // ============================================================================
  // Toolbar development: add all new toolbar icons to the showMore submenu below.
  // Keep the main toolbar compact by placing additional actions in moreControls.
  // ============================================================================
  const moreControls = (
    <>
      {tb(es.superscript, t('compose.context.superscript'), e => { e.preventDefault(); editor.chain().focus().toggleSuperscript().run(); }, <span>x<sup>2</sup></span>)}
      {tb(es.subscript, t('compose.context.subscript'), e => { e.preventDefault(); editor.chain().focus().toggleSubscript().run(); }, <span>x<sub>2</sub></span>)}
      {tb(false, t('compose.context.indentIncrease'), e => { e.preventDefault(); editor.chain().focus().changeIndent(1).run(); }, <span aria-hidden="true">⇥</span>)}
      {tb(false, t('compose.context.indentDecrease'), e => { e.preventDefault(); editor.chain().focus().changeIndent(-1).run(); }, <span aria-hidden="true">⇤</span>)}
      {extraControls}
      {pluginContext && <PluginSlot name="compose-actions" ctx={{ ...pluginContext, isMobile }} />}
      {aiButton}
      {onToggleHtml && (
        <button type="button" title={htmlMode ? 'Back to rich text' : 'Edit HTML source'}
          aria-label={htmlMode ? 'Back to rich text' : 'Edit HTML source'}
          onMouseDown={e => { e.preventDefault(); onToggleHtml(); }} style={{
            background: htmlMode ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4,
            padding: isMobile ? '6px 10px' : '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
            color: htmlMode ? 'var(--accent)' : 'var(--text-secondary)',
            fontFamily: 'monospace', fontSize: 11, fontWeight: 600, letterSpacing: '-0.5px',
          }}>{'</>'}</button>
      )}
    </>
  );

  return (
    <>
      {isMobile ? (
        <>
          <div ref={mobileBarRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', padding: '2px 0' }}>
            {mtb(es.bold, 'Bold', e => { e.preventDefault(); editor.chain().focus().toggleBold().run(); }, <b>B</b>)}
            {mtb(es.italic, 'Italic', e => { e.preventDefault(); editor.chain().focus().toggleItalic().run(); }, <i>I</i>)}
            {mtb(es.underline, 'Underline', e => { e.preventDefault(); editor.chain().focus().toggleUnderline().run(); }, <u>U</u>)}
            {mtb(es.strike, 'Strikethrough', e => { e.preventDefault(); editor.chain().focus().toggleStrike().run(); }, <s>S</s>)}
            {onAttach && (
              <button title={t('compose.toolbar.attachFile')} onMouseDown={e => { e.preventDefault(); onAttach(); }}
                style={{ background: 'none', border: 'none', borderRadius: 4, padding: '6px 4px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, color: 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
                </svg>
              </button>
            )}
            <button ref={linkBtnRef} title={t('compose.toolbar.insertLink')} onMouseDown={openLink}
              style={{ background: es.link ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, color: es.link ? 'var(--accent)' : 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>
            </button>
            {signatureControl}
            {tableButton}
            <button title={t('compose.toolbar.moreFormatting')} aria-expanded={showMore} onMouseDown={toggleMore}
              style={{ background: showMore ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', color: showMore ? 'var(--accent)' : 'var(--text-secondary)', cursor: 'pointer', fontSize: 18, fontWeight: 300, lineHeight: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, WebkitTapHighlightColor: 'transparent' }}>+</button>
          </div>
          {showMore && (
            <div ref={mobileMoreRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', padding: '2px 0', flexWrap: 'wrap' }}>
              <button ref={typeMenuBtnRef} title={t('compose.toolbar.typography')} onMouseDown={openTypeMenu}
                style={{ background: typeMenuPos ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 10px', cursor: 'pointer', display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 6, color: typeMenuPos ? 'var(--accent)' : 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent' }}>
                <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)', lineHeight: 1 }}>A</span>
                  <span style={{ width: 14, height: 3, borderRadius: 1, background: es.color || 'var(--text-primary)' }} />
                </span>
                <svg width="9" height="9" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path d="M5.2 7.4 10 12.2l4.8-4.8 1.1 1.2L10 14.5 4.1 8.6z"/>
                </svg>
              </button>
              <Sep />
              {mtb(es.alignLeft, 'Align left', e => { e.preventDefault(); editor.chain().focus().setTextAlign('left').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="18" y2="18"/></svg>)}
              {mtb(es.alignCenter, 'Align center', e => { e.preventDefault(); editor.chain().focus().setTextAlign('center').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="6" y1="12" x2="18" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>)}
              {mtb(es.alignRight, 'Align right', e => { e.preventDefault(); editor.chain().focus().setTextAlign('right').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="9" y1="12" x2="21" y2="12"/><line x1="6" y1="18" x2="21" y2="18"/></svg>)}
              {mtb(es.directionLtr, t('compose.toolbar.directionLtr'), e => { e.preventDefault(); editor.chain().focus().setTextDirection('ltr').run(); }, <DirectionIcon size={15} />)}
              {mtb(es.directionRtl, t('compose.toolbar.directionRtl'), e => { e.preventDefault(); editor.chain().focus().setTextDirection('rtl').run(); }, <DirectionIcon rtl size={15} />)}
              <Sep />
              {mtb(es.bulletList, 'Bullet list', e => { e.preventDefault(); editor.chain().focus().toggleBulletList().run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/></svg>)}
              {mtb(es.orderedList, 'Numbered list', e => { e.preventDefault(); editor.chain().focus().toggleOrderedList().run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><text x="1" y="8" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">1.</text><text x="1" y="14" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">2.</text><text x="1" y="20" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">3.</text></svg>)}
              {moreControls}
            </div>
          )}
        </>
      ) : (
      <div ref={desktopBarRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', gap: 2, padding: '4px 10px', flexWrap: 'wrap', alignItems: 'center' }}>
        {onAttach && (
          <button title={t('compose.toolbar.attachFile')} onMouseDown={e => { e.preventDefault(); onAttach(); }}
            style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary)' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
            </svg>
          </button>
        )}

        <Sep />

        {tb(es.bold, 'Bold', e => { e.preventDefault(); editor.chain().focus().toggleBold().run(); }, <b>B</b>)}
        {tb(es.italic, 'Italic', e => { e.preventDefault(); editor.chain().focus().toggleItalic().run(); }, <i>I</i>)}
        {tb(es.underline, 'Underline', e => { e.preventDefault(); editor.chain().focus().toggleUnderline().run(); }, <u>U</u>)}
        {tb(es.strike, 'Strikethrough', e => { e.preventDefault(); editor.chain().focus().toggleStrike().run(); }, <s>S</s>)}

        <Sep />
        
        <button ref={typeMenuBtnRef} title={t('compose.toolbar.typography')} onMouseDown={openTypeMenu}
          style={{ background: typeMenuPos ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', flexDirection: 'row', alignItems: 'center', gap: 1, color: typeMenuPos ? 'var(--accent)' : 'var(--text-secondary)' }}>
          <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', lineHeight: 1 }}>A</span>
            <span style={{ width: 12, height: 3, borderRadius: 1, background: es.color || 'var(--text-primary)' }} />
          </span>
          <svg width="9" height="9" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path d="M5.2 7.4 10 12.2l4.8-4.8 1.1 1.2L10 14.5 4.1 8.6z"/>
          </svg>
        </button>
        
        <Sep />

        {tb(es.alignLeft, 'Align left', e => { e.preventDefault(); editor.chain().focus().setTextAlign('left').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="18" y2="18"/></svg>)}
        {tb(es.alignCenter, 'Align center', e => { e.preventDefault(); editor.chain().focus().setTextAlign('center').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="6" y1="12" x2="18" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>)}
        {tb(es.alignRight, 'Align right', e => { e.preventDefault(); editor.chain().focus().setTextAlign('right').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="9" y1="12" x2="21" y2="12"/><line x1="6" y1="18" x2="21" y2="18"/></svg>)}
        {tb(es.directionLtr, t('compose.toolbar.directionLtr'), e => { e.preventDefault(); editor.chain().focus().setTextDirection('ltr').run(); }, <DirectionIcon size={13} />)}
        {tb(es.directionRtl, t('compose.toolbar.directionRtl'), e => { e.preventDefault(); editor.chain().focus().setTextDirection('rtl').run(); }, <DirectionIcon rtl size={13} />)}

        <Sep />

        {tb(es.bulletList, 'Bullet list', e => { e.preventDefault(); editor.chain().focus().toggleBulletList().run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/></svg>)}
        {tb(es.orderedList, 'Numbered list', e => { e.preventDefault(); editor.chain().focus().toggleOrderedList().run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><text x="1" y="8" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">1.</text><text x="1" y="14" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">2.</text><text x="1" y="20" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">3.</text></svg>)}

        <Sep />

        <TBtn ref={linkBtnRef} active={es.link} title={t('compose.toolbar.insertLink')} onMouseDown={openLink}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>
        </TBtn>
        <button ref={emojiBtnRef} title="Emoji" onMouseDown={openEmoji}
          style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}>
          <span style={{ fontSize: 13, lineHeight: 1 }}>😀</span>
        </button>

        <Sep />

        {onInsertImage && (
          <button title={t('compose.toolbar.insertImage')} onMouseDown={e => { e.preventDefault(); onInsertImage(); }}
            style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary)' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>
            </svg>
          </button>
        )}

        {tableButton}

        {signatureControl}

        {moreMenuButton}

      </div>
      )}

      {!isMobile && showMore && (
        <div ref={desktopMoreRef} style={{
          borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center',
          justifyContent: 'flex-end', padding: '4px 10px', gap: 2, flexWrap: 'wrap',
        }}>
          {moreControls}
        </div>
      )}

      {/* Popups — position:fixed so they escape any overflow clipping */}
      {typeMenuPos && (
        <div ref={typeMenuRef} style={{
          position: 'fixed', top: descale(typeMenuPos.top, uiScale), left: descale(typeMenuPos.left, uiScale), zIndex: 9900,
          width: typeMenuPos.width, boxSizing: 'border-box',
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '10px 12px', boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexDirection: 'column', gap: 10,
        }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 68px', gap: 8 }}>
            <select
              value={es.fontFamily || localStorage.getItem('mailflow_compose_font_family') || ''}
              onMouseDown={saveSelection}
              onChange={e => applyFontFamily(e.target.value)}
              style={{
                minWidth: 0, background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                borderRadius: 5, color: 'var(--text-primary)', fontSize: 12,
                padding: '5px 8px', cursor: 'pointer', outline: 'none',
              }}
            >
              <option value="">{t('compose.toolbar.fontDefault')}</option>
              {FONT_GROUPS.map(g => (
                <optgroup key={g.label} label={g.label}>
                  {g.fonts.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                </optgroup>
              ))}
            </select>
            <select
              value={es.fontSize || localStorage.getItem('mailflow_compose_font_size') || DEFAULT_FONT_SIZE}
              onMouseDown={saveSelection}
              onChange={e => applyFontSize(e.target.value)}
              style={{
                minWidth: 0, background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                borderRadius: 5, color: 'var(--text-primary)', fontSize: 12,
                padding: '5px 6px', cursor: 'pointer', outline: 'none',
              }}
            >
              {FONT_SIZES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
          <ColorMenuSection
            title={t('compose.toolbar.textColor')}
            colors={COLORS}
            activeColor={es.color}
            onColor={applyTextColor}
            onClear={() => applyTextColor(null)}
            clearLabel={t('compose.toolbar.removeColor')}
            customColorLabel={t('compose.toolbar.customColor')}
            noColorLabel={t('compose.toolbar.noColor')}
            showClear={false}
          />
          <ColorMenuSection
            title={t('compose.toolbar.highlight')}
            colors={HIGHLIGHT_COLORS}
            activeColor={es.backgroundColor}
            onColor={applyBackgroundColor}
            onClear={() => applyBackgroundColor(null)}
            clearLabel={t('compose.toolbar.removeHighlight')}
            customColorLabel={t('compose.toolbar.customColor')}
            noColorLabel={t('compose.toolbar.noColor')}
            showNoColor
          />
        </div>
      )}

      {linkPos && (
        <div ref={linkPopRef} style={{
          position: 'fixed', top: descale(linkPos.top, uiScale), left: descale(linkPos.left, uiScale), zIndex: 9900,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '10px 12px', boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexDirection: 'column', gap: 8, width: 280,
        }}>
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 500 }}>{t('compose.toolbar.insertLink')}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <input ref={linkInputRef} value={linkUrl} onChange={e => setLinkUrl(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitLink(); } if (e.key === 'Escape') setLinkPos(null); }}
              placeholder="https://..."
              style={{ flex: 1, background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 5, padding: '6px 8px', color: 'var(--text-primary)', fontSize: 12, outline: 'none' }} />
            <button onMouseDown={e => { e.preventDefault(); submitLink(); }}
              style={{ background: 'var(--accent)', border: 'none', borderRadius: 5, color: 'var(--accent-text)', fontSize: 12, padding: '6px 12px', cursor: 'pointer', flexShrink: 0 }}>{t('compose.toolbar.apply')}</button>
          </div>
          {es.link && (
            <button onMouseDown={e => { e.preventDefault(); editor.chain().focus().unsetLink().run(); setLinkPos(null); }}
              style={{ background: 'none', border: 'none', color: 'var(--red)', fontSize: 11, cursor: 'pointer', padding: 0, textAlign: 'left' }}>
              Remove link
            </button>
          )}
        </div>
      )}

      {emojiPos && emojiPickerRef.current && (
        <div ref={emojiPopRef} style={{ position: 'fixed', top: descale(emojiPos.top, uiScale), bottom: descale(emojiPos.bottom, uiScale), left: descale(emojiPos.left, uiScale), zIndex: 9900, height: 284, overflow: 'hidden', borderRadius: 8 }}>
          <emojiPickerRef.current.Picker data={emojiPickerRef.current.data} onEmojiSelect={emoji => { editor.chain().focus().insertContent(emoji.native).run(); setEmojiPos(null); }}
            theme="auto" previewPosition="none" skinTonePosition="none"
            perLine={7} emojiSize={18} emojiButtonSize={26} maxFrequentRows={1} />
        </div>
      )}

      {tablePos && (
        <TableInsertMenu key={tablePos.properties ? 'properties' : 'insert'} position={tablePos} uiScale={uiScale} containerRef={tablePopRef}
          initialAdvanced={tablePos.properties} editing={tablePos.properties}
          initialValues={tablePos.properties ? tableOptions(editor.state) : undefined}
          onClose={() => setTablePos(null)}
          onInsert={options => {
            const chain = restoreSelection(editor.chain().focus());
            if (tablePos.properties) chain.command(({ state, dispatch }) => updateTableProperties(options)(state, dispatch)).run();
            else chain.insertContent(createTableContent(options)).run();
            setTablePos(null);
          }}
          onRemove={editor.isActive('table') ? () => {
            editor.chain().focus().deleteTable().run();
            setTablePos(null);
          } : undefined}
        />
      )}
      {aiMenuPos && (
        <div ref={aiMenuRef} style={{
          position: 'fixed', top: descale(aiMenuPos.top, uiScale), left: descale(aiMenuPos.left, uiScale), zIndex: 9999,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
          padding: '4px 0', minWidth: 148,
        }}>
          {[
            // A reply is written from the conversation, which Write draft does not read.
            aiReplyEnabled
              ? { key: 'reply', label: t('compose.toolbar.aiReply') }
              : { key: 'draft', label: t('compose.toolbar.aiWriteDraft') },
            { key: 'improve', label: t('compose.toolbar.aiImprove') },
            { key: 'shorten', label: t('compose.toolbar.aiShorten') },
            { key: 'grammar', label: t('compose.toolbar.aiFixGrammar') },
          ].map(({ key, label }) => (
            <button key={key} onMouseDown={e => {
              e.preventDefault();
              setAiMenuPos(null);
              onAiAction(key);
            }} style={{
              display: 'block', width: '100%', textAlign: 'left',
              background: 'none', border: 'none', padding: '7px 14px',
              fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer',
            }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
            >{label}</button>
          ))}
        </div>
      )}
    </>
  );
}

function TitleBtn({ children, onClick, danger, title }) {
  const [hov, setHov] = useState(false);
  return (
    <button onClick={onClick} title={title}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
      style={{
        background: hov ? (danger ? 'var(--red)' : 'var(--bg-hover)') : 'var(--bg-elevated)',
        border: 'none', borderRadius: 4, padding: '4px',
        color: hov && danger ? 'white' : 'var(--text-tertiary)',
        cursor: 'pointer', display: 'flex', alignItems: 'center', transition: 'all 0.1s',
      }}
    >
      {children}
    </button>
  );
}

function DropItem({ icon, label, active, onClick }) {
  const [hov, setHov] = useState(false);
  return (
    <div onClick={onClick}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '9px 14px', cursor: 'pointer',
        background: hov ? 'var(--bg-hover)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text-primary)',
        fontSize: 13, transition: 'background 0.08s',
      }}
    >
      <span style={{ color: active ? 'var(--accent)' : 'var(--text-tertiary)' }}>{icon}</span>
      {label}
      {active && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" style={{ marginLeft: 'auto' }}>
          <polyline points="20 6 9 17 4 12"/>
        </svg>
      )}
    </div>
  );
}


function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

function AttachmentChips({ attachments, onRemove, mobile }) {
  return (
    <div style={{
      display: 'flex', flexWrap: 'wrap', gap: 6,
      padding: mobile ? '6px 16px' : '6px 14px',
      borderBottom: '1px solid var(--border-subtle)',
      flexShrink: 0,
    }}>
      {attachments.map((a, i) => (
        <span key={i} style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
          borderRadius: 6, padding: '3px 6px 3px 8px', fontSize: 11,
          color: 'var(--text-secondary)', maxWidth: 240,
        }}>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ flexShrink: 0 }}>
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
          </svg>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{a.name}</span>
          {/* A message forwarded as an attachment has no size until the server fetches it. */}
          {a.size != null && <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>{formatBytes(a.size)}</span>}
          <button
            type="button"
            onClick={() => onRemove(i)}
            style={{ background: 'none', border: 'none', padding: '0 0 0 2px', cursor: 'pointer', color: 'var(--text-tertiary)', display: 'flex', lineHeight: 1, flexShrink: 0 }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </span>
      ))}
    </div>
  );
}

function ChipInput({ chips, onChipsChange, value, onChange, placeholder, autoFocus, inputRef: givenInputRef, inputStyle, getSuggestions, containerStyle, onCopies }) {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const [suggestions, setSuggestions] = useState([]);
  const [suggIdx, setSuggIdx] = useState(-1);
  const debounceRef = useRef(null);
  const wrapperRef = useRef(null);
  const ownInputRef = useRef(null);
  const inputRef = givenInputRef ?? ownInputRef;
  const [dropStyle, setDropStyle] = useState(null);
  const [menu, setMenu] = useState(null); // { x, y, index } | null — recipient chip context menu
  const longPressRef = useRef(null);

  // Debounce contact suggestions — only when getSuggestions is wired up
  useEffect(() => {
    if (!getSuggestions) return;
    clearTimeout(debounceRef.current);
    const q = value.trim();
    if (q.length < 2) { setSuggestions([]); setSuggIdx(-1); setDropStyle(null); return; }
    debounceRef.current = setTimeout(async () => {
      try {
        const results = await getSuggestions(q);
        if (!results.length) { setSuggestions([]); setDropStyle(null); return; }
        // Measure wrapper position for the fixed dropdown — escapes overflow:auto containers
        if (wrapperRef.current) {
          const rect = wrapperRef.current.getBoundingClientRect();
          // Cap the height so a long list overflows and scrolls inside its own box
          // rather than extending behind the mobile keyboard (which lets the drag
          // fall through and scroll the page underneath).
          const avail = (window.visualViewport?.height || window.innerHeight) - rect.bottom - 16;
          setDropStyle({ top: rect.bottom + 2, left: rect.left, width: Math.max(rect.width, 220), maxHeight: Math.max(120, Math.min(240, avail)) });
        }
        setSuggestions(results);
        setSuggIdx(-1);
      } catch { /* intentional */ }
    }, 200);
    return () => clearTimeout(debounceRef.current);
  }, [value, getSuggestions]);

  const clearSuggestions = () => { setSuggestions([]); setSuggIdx(-1); setDropStyle(null); };

  // A pasted list ("Ann <ann@x.com>, Bob <bob@x.com>") becomes one chip per address (#806),
  // and `mailto:` prefixes are stripped automatically.
  // Cc and Bcc recipients of a `mailto:` go to those fields (see addCopies). Called after this
  // field's own onChipsChange: in the Cc or Bcc field that sets the chips outright, and would
  // drop what addCopies queued before it.
  const routeCopies = ({ cc = [], bcc = [] } = {}) => {
    if (cc.length || bcc.length) onCopies?.({ cc, bcc });
  };

  const commitInput = () => {
    const parsed = parseRecipientList(value);
    const recipients = parsed.parts;
    const copied = parsed.cc.length > 0 || parsed.bcc.length > 0;
    if (recipients.length) onChipsChange([...chips, ...recipients]);
    routeCopies(parsed);
    if (recipients.length || copied || (value.trim() && !isUnfinishedMailto(value))) onChange('');
    clearSuggestions();
  };

  const handlePaste = (event) => {
    const pastedText = readPastedRecipientText(event.clipboardData);
    if (!pastedText) return;
    const input = event.currentTarget;
    const start = input.selectionStart ?? value.length;
    const end = input.selectionEnd ?? value.length;
    const result = applyRecipientPaste({ value, selectionStart: start, selectionEnd: end, pastedText });
    if (!result) return;
    event.preventDefault();
    if (result.kind === 'chips') {
      onChipsChange([...chips, ...result.recipients]);
      onChange('');
      clearSuggestions();
      routeCopies(result);
    } else {
      onChange(result.value);
      routeCopies(result);
      if (end < value.length && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (document.activeElement === input) {
            try { input.setSelectionRange(result.caret, result.caret); } catch { /* intentional */ }
          }
        });
      }
    }
  };

  const handleChange = (e) => {
    const nextValue = e.target.value;
    const inputType = e.nativeEvent?.inputType;
    if (inputType === 'insertFromPaste' || inputType === 'insertFromDrop') {
      const parsed = parseRecipientList(nextValue);
      if (parsed.parts.length >= 2) {
        onChipsChange([...chips, ...parsed.parts]);
        onChange('');
        clearSuggestions();
        routeCopies(parsed);
        return;
      }
      if (parsed.strippedMailto) {
        onChange(parsed.parts[0] || '');
        routeCopies(parsed);
        return;
      }
    }
    onChange(nextValue);
  };

  const commitSuggestion = (contact) => {
    const formatted = contact.name ? `${contact.name} <${contact.email}>` : contact.email;
    onChipsChange([...chips, formatted]);
    onChange('');
    clearSuggestions();
  };

  const handleKeyDown = (e) => {
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSuggIdx(i => Math.min(i + 1, suggestions.length - 1)); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSuggIdx(i => Math.max(i - 1, -1)); return; }
      if (e.key === 'Escape') { clearSuggestions(); return; }
      // Enter/Tab with the dropdown open: use the highlighted suggestion; if none is
      // highlighted, commit a fully-typed email literally, otherwise take the top
      // suggestion. Previously an un-highlighted Enter fell through and committed the
      // raw typed text (e.g. a name like "tommy"), which then failed recipient
      // validation at send time.
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const parsed = parseChips(value);
        if (suggIdx >= 0) commitSuggestion(suggestions[suggIdx]);
        else if (parsed.length > 1 || (parsed.length === 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed[0]))) commitInput();
        else commitSuggestion(suggestions[0]);
        return;
      }
    }
    if (e.key === ',' && endsInsideRecipient(value)) return; // part of a quoted name, typed as is
    if (e.key === ',' || e.key === 'Enter' || e.key === 'Tab') {
      if (value.trim()) { e.preventDefault(); commitInput(); }
    } else if (e.key === 'Backspace' && !value && chips.length) {
      onChipsChange(chips.slice(0, -1));
    }
  };

  // Pull the bare email out of a chip string ("Jane <jane@x.com>" -> "jane@x.com").
  const chipEmail = (chip) => {
    const m = (chip || '').match(/<([^>]+)>/);
    return (m ? m[1] : chip || '').trim();
  };
  const copyText = (text) => { copyToClipboard(text); };

  // Load a chip back into the input for editing, preserving any half-typed text.
  const startEdit = (i) => {
    const chipText = chips[i];
    const rest = chips.filter((_, j) => j !== i);
    const pendingParse = parseRecipientList(value);
    const pending = pendingParse.parts;
    onChipsChange(pending.length ? [...rest, ...pending] : rest);
    routeCopies(pendingParse);
    onChange(chipText);
    clearSuggestions();
    setMenu(null);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  // Open the chip menu, clamped so it stays within the viewport.
  const openMenu = (clientX, clientY, index) => {
    setMenu({ x: Math.min(clientX, window.innerWidth - 176), y: Math.min(clientY, window.innerHeight - 168), index });
  };
  const onChipTouchStart = (e, i) => {
    const touch = e.touches[0];
    clearTimeout(longPressRef.current);
    longPressRef.current = setTimeout(() => openMenu(touch.clientX, touch.clientY, i), 500);
  };
  const cancelLongPress = () => clearTimeout(longPressRef.current);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKey); };
  }, [menu]);

  const menuItems = menu ? [
    { label: t('common.edit'),                   fn: () => startEdit(menu.index) },
    { label: t('compose.recipientMenu.copy'),    fn: () => { copyText(chipEmail(chips[menu.index])); setMenu(null); } },
    { label: t('compose.recipientMenu.copyAll'), fn: () => { copyText(chips.map(chipEmail).join(', ')); setMenu(null); } },
    { label: t('common.remove'),                 fn: () => { onChipsChange(chips.filter((_, j) => j !== menu.index)); setMenu(null); }, danger: true },
  ] : [];

  return (
    <div ref={wrapperRef} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, flex: 1, alignItems: 'center', padding: '5px 0', minWidth: 0, ...containerStyle }}>
      {chips.map((chip, i) => (
        <span key={i}
          title={chip}
          onDoubleClick={() => startEdit(i)}
          onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, i); }}
          onTouchStart={(e) => onChipTouchStart(e, i)}
          onTouchEnd={cancelLongPress}
          onTouchMove={cancelLongPress}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 3,
            background: 'var(--accent-dim)', color: 'var(--accent)',
            borderRadius: 6, padding: '2px 6px 2px 8px', fontSize: 12,
            maxWidth: 220, cursor: 'default', userSelect: 'none',
          }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{chip}</span>
          <button
            type="button"
            onClick={() => onChipsChange(chips.filter((_, j) => j !== i))}
            style={{ background: 'none', border: 'none', padding: '0 0 0 2px', cursor: 'pointer', color: 'var(--accent)', display: 'flex', lineHeight: 1, flexShrink: 0 }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onBlur={commitInput}
        onPaste={handlePaste}
        placeholder={chips.length ? '' : placeholder}
        autoFocus={autoFocus}
        style={{ ...inputStyle, flex: '1 1 80px', minWidth: 80 }}
      />
      {suggestions.length > 0 && dropStyle && (
        <div
          onMouseDown={e => e.preventDefault()} /* keep the input focused; don't clear on interaction */
          style={{
            position: 'fixed',
            top: descale(dropStyle.top, uiScale), left: descale(dropStyle.left, uiScale), width: descale(dropStyle.width, uiScale),
            maxHeight: descale(dropStyle.maxHeight, uiScale),
            zIndex: 9800,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 8, boxShadow: 'var(--shadow-popover)',
            overflowY: 'auto', overflowX: 'hidden', touchAction: 'pan-y',
            WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
          }}>
          {suggestions.map((contact, i) => (
            <div
              key={contact.email}
              onClick={() => commitSuggestion(contact)}
              onMouseEnter={() => setSuggIdx(i)}
              style={{
                padding: '8px 12px', cursor: 'pointer',
                background: i === suggIdx ? 'var(--bg-hover)' : 'transparent',
                borderBottom: i < suggestions.length - 1 ? '1px solid var(--border-subtle)' : 'none',
                transition: 'background 0.08s',
              }}
            >
              {contact.name && (
                <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 500, lineHeight: 1.3 }}>
                  {contact.name}
                </div>
              )}
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', lineHeight: 1.3 }}>
                {contact.email}
              </div>
            </div>
          ))}
        </div>
      )}
      {menu && (
        <div
          onPointerDown={e => e.stopPropagation()}
          style={{
            position: 'fixed', top: descale(menu.y, uiScale), left: descale(menu.x, uiScale), zIndex: 9900, minWidth: 160,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 8, boxShadow: 'var(--shadow-popover)', overflow: 'hidden', padding: 4,
          }}
        >
          {menuItems.map(item => (
            <div
              key={item.label}
              onClick={item.fn}
              style={{
                padding: '8px 12px', fontSize: 13, cursor: 'pointer', borderRadius: 6,
                color: item.danger ? 'var(--red)' : 'var(--text-primary)', whiteSpace: 'nowrap',
              }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            >
              {item.label}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
