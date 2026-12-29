import { notifyMessageRowsDeleted } from './messageRowsDeleted.js';
import { query } from './db.js';
import { rememberDroppedRows } from './movedRowCarry.js';
import { resolveArchiveFolder, isAllMailFolder, resolveTrashFolder, resolveAllTrashPaths, getDeleteStrategy, adjustFolderCounts } from '../utils/mailUtils.js';
import { applyLabel } from './labels.js';

// ── Apply label (D#751) ────────────────────────────────────────────────────────────────────────
// A rule can file mail under a label by name, in any account: the name resolves, per account, to
// a folder of that name in the account's own hierarchy ('Receipt', or 'INBOX.Receipt' on a server
// that nests everything under INBOX), created the first time it is used, and the message is
// COPIED there (labels.js), as GTD's labels are. On Gmail that copy is a real Gmail label.
//
// A label is applied before any rule moves the message (the forward barrier below covers it), and
// a label that could not be applied keeps every move, archive or delete from taking the message
// out of the inbox: it is still there for the next run, which applies the label once it can.
// Each account's last failure is kept on the rule (label_failures) for the rule list to show.
export const MAX_LABEL_NAME_LENGTH = 100;
const hasControlCharacter = value => [...value].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

// Why `name` cannot be a label, or null. '/' nests ('Receipts/2026'); IMAP's list wildcards and
// control characters cannot be part of a folder name, and INBOX is not a label.
export function labelNameError(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) return 'Apply label needs a label name';
  if (value.length > MAX_LABEL_NAME_LENGTH) return `Label names can be at most ${MAX_LABEL_NAME_LENGTH} characters`;
  if (/[*%\\]/.test(value) || hasControlCharacter(value)) return 'Label names cannot contain *, %, \\ or control characters';
  const parts = value.split('/');
  if (parts.some(part => !part.trim() || part === '.' || part === '..')) {
    return 'Label names cannot start or end with /, or have an empty part';
  }
  if (parts[0].trim().toUpperCase() === 'INBOX') return 'A label cannot be named INBOX';
  return null;
}

// The label's folder in this account, created if missing: once per run of the rules for each
// account and label, a failure included, so a batch does not open a connection per message.
function labelFolderFor(imapManager, account, name, resolverCache) {
  const key = `label:${account.id}:${name}`;
  if (!resolverCache[key]) {
    resolverCache[key] = imapManager.ensureFolder(account, name, { resolvePath: true }).then(result => result.path);
    resolverCache[key].catch(() => {});
  }
  return resolverCache[key];
}

// Each Apply label rule's outcome in this run, per account: { ok, error, subject }.
function noteLabelOutcome(resolverCache, ruleId, accountId, outcome) {
  const outcomes = (resolverCache.labelOutcomes ||= new Map());
  const key = `${ruleId}:${accountId}`;
  const seen = outcomes.get(key) || { ruleId, accountId, ok: 0 };
  if (outcome.error) Object.assign(seen, { error: outcome.error, subject: outcome.subject, label: outcome.label });
  else seen.ok += 1;
  outcomes.set(key, seen);
}

// Keeps each rule's per-account failure: a failure in this run replaces it, a run that labelled
// mail without one clears it. A rule without a failure on record and nothing failed is left alone.
async function recordLabelOutcomes(rules, resolverCache) {
  const outcomes = resolverCache.labelOutcomes;
  if (!outcomes?.size) return;
  for (const { ruleId, accountId, ok, error, subject, label } of outcomes.values()) {
    const rule = rules.find(r => r.id === ruleId);
    try {
      if (error) {
        const entry = { at: new Date().toISOString(), label, error: String(error).slice(0, 300), subject: String(subject || '').slice(0, 120) };
        await query(
          `UPDATE inbox_rules SET label_failures = jsonb_set(COALESCE(label_failures, '{}'), ARRAY[$2::text], $3::jsonb)
           WHERE id = $1`,
          [ruleId, accountId, JSON.stringify(entry)]
        );
      } else if (ok > 0 && rule?.label_failures && Object.hasOwn(rule.label_failures, accountId)) {
        await query('UPDATE inbox_rules SET label_failures = label_failures - $2::text WHERE id = $1', [ruleId, accountId]);
      }
    } catch (err) {
      console.error(`inboxRules: could not record the label outcome of rule ${ruleId}:`, err.message);
    }
  }
}

async function getRulesForAccount(userId, accountId) {
  const result = await query(
    `SELECT * FROM inbox_rules
     WHERE user_id = $1 AND enabled = true
       AND (account_id IS NULL OR account_id = $2)
     ORDER BY priority ASC, created_at ASC`,
    [userId, accountId]
  );
  return result.rows;
}

function normalizeStr(val) {
  return (val || '').toLowerCase().trim();
}

// Returns true if a user-supplied regex is unsafe to run: too long, uncompilable,
// or a catastrophic-backtracking shape. User regexes run synchronously on the event
// loop for every incoming message, so a single bad pattern can freeze the whole
// server (ReDoS). Exported so rules can be rejected at creation time too.
export function isDangerousRegex(src) {
  if (!src || typeof src !== 'string' || src.length > 200) return true;
  // Quantified alternation / quantifier-then-quantifier, e.g. (a|a)+, (a+).*+ .
  if (/\(.*[+*]\).*[+*]|\(.*\|.*\).*[+*]/.test(src)) return true;
  // Nested quantifiers of any form, incl. bounded {n,m}: (a+)+, (a{1,9}){1,9}, (a*)? .
  // Linear scan tracking whether the current group already contains a quantifier;
  // a quantifier applied to such a group is the classic exponential shape.
  const groupHasQuant = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }                                   // escaped literal
    if (c === '[') { i++; while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } continue; } // char class
    if (c === '(') { groupHasQuant.push(false); continue; }
    if (c === '*' || c === '+' || c === '{' || c === '?') { if (groupHasQuant.length) groupHasQuant[groupHasQuant.length - 1] = true; continue; }
    if (c === ')') {
      const inner = groupHasQuant.pop();
      const next = src[i + 1];
      if (inner && (next === '*' || next === '+' || next === '{' || next === '?')) return true;
    }
  }
  try { new RegExp(src); } catch { return true; }
  return false;
}

function matchOperator(operator, fieldVal, ruleVal) {
  const f = normalizeStr(fieldVal);
  const r = normalizeStr(ruleVal);
  // A blank rule value with contains/starts_with/ends_with matches every string
  // in JavaScript (e.g. 'anything'.includes('') === true). Treat it as no-match
  // so a rule whose condition value was accidentally left empty never becomes a
  // silent match-all that deletes or moves every incoming message.
  if (!r) return false;
  switch (operator) {
    case 'contains':     return f.includes(r);
    case 'not_contains': return !f.includes(r);
    case 'equals':       return f === r;
    case 'starts_with':  return f.startsWith(r);
    case 'ends_with':    return f.endsWith(r);
    case 'regex': {
      // Reject catastrophic-backtracking patterns before compiling (ReDoS guard);
      // user patterns run synchronously on every incoming message.
      if (isDangerousRegex(ruleVal)) return false;
      try {
        return new RegExp(ruleVal, 'i').test(fieldVal || '');
      } catch {
        return false;
      }
    }
    default:             return false;
  }
}

// The text body rules compare against, or null when it can't be checked: the body hasn't been
// downloaded (both columns NULL), or the message has only an HTML part, whose text body_text
// leaves empty. An empty body_text with no HTML is a downloaded empty body.
export function ruleBodyText(row) {
  if (!row) return null;
  const text = row.body_text;
  if (typeof text !== 'string') return null;
  if (text === '' && row.has_html) return null;
  return text;
}

function evaluateCondition(cond, msg) {
  if (!cond || typeof cond.field !== 'string') return false;
  const { field, operator, value } = cond;
  switch (field) {
    case 'from': {
      // not_contains must require BOTH email and name to not contain the value.
      // A sender "Alice <alice@example.com>" would wrongly escape a not_contains filter
      // using OR because the display name "Alice" doesn't contain the domain.
      if (operator === 'not_contains') {
        return matchOperator('not_contains', msg.fromEmail, value) &&
               matchOperator('not_contains', msg.fromName, value);
      }
      return matchOperator(operator, msg.fromEmail, value) ||
             matchOperator(operator, msg.fromName, value);
    }
    case 'to': {
      const addrs = Array.isArray(msg.to) ? msg.to : [];
      if (!addrs.length) return false;
      // not_contains must mean none of the recipients contain the value.
      // Using some() for not_contains would fire whenever any single address or name
      // field does not contain the value — almost always true for multi-recipient messages.
      if (operator === 'not_contains') {
        return addrs.every(a =>
          matchOperator('not_contains', a.email, value) &&
          matchOperator('not_contains', a.name, value)
        );
      }
      return addrs.some(a =>
        matchOperator(operator, a.email, value) ||
        matchOperator(operator, a.name, value)
      );
    }
    case 'subject': {
      return matchOperator(operator, msg.subject, value);
    }
    case 'has_attachment': {
      return !!msg.hasAttachments;
    }
    case 'read_status': {
      // value is 'read' or 'unread'. Mirror the msg.isRead ?? msg.is_read fallback
      // used by the action handlers so both the real-time and run-rules message
      // shapes are covered. Any non-'read' value is treated as 'unread'.
      const isRead = !!(msg.isRead ?? msg.is_read);
      return value === 'read' ? isRead : !isRead;
    }
    // A body or header MailFlow hasn't loaded can't be checked, and a condition that can't be
    // checked never matches (#938). Read as an empty string, "does not contain" matched every such
    // message, and a delete or forward rule then ran on all of them. In an AND rule the rule fails;
    // an OR rule can still match on another condition.
    case 'body': {
      if (typeof msg._bodyText !== 'string') return false;
      return matchOperator(operator, msg._bodyText, value);
    }
    case 'header': {
      const headerName = (cond.headerName || '').toLowerCase().trim();
      if (!headerName) return false;
      const headers = msg.parsedHeaders;
      if (!headers || typeof headers !== 'object') return false;
      // Headers loaded but this one absent is known: "does not contain" is rightly true there.
      const headerVal = headers[headerName] || '';
      return matchOperator(operator, headerVal, value);
    }
    default:
      return false;
  }
}

function evaluateRule(rule, msg) {
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  if (conditions.length === 0) return false;
  if (rule.condition_logic === 'OR') {
    return conditions.some(c => evaluateCondition(c, msg));
  }
  return conditions.every(c => evaluateCondition(c, msg));
}

// Applies inbox rules to a batch of new INBOX messages. Returns { remaining, mutedIds, notifyMessages }:
//   remaining      — messages still in INBOX after rules ran (moved/archived/deleted excluded)
//   mutedIds       — IDs of remaining messages that had mark_read applied by a rule;
//                    the caller uses this to suppress sound/toast/push for silenced mail
//   notifyMessages — messages a rule with the "notify" action moved or archived out of the
//                    Inbox (#588): filing mail used to make it silent, and these are alerted for
//                    like inbox mail. Never mail a rule deleted. A notify rule also outranks a
//                    mark_read rule's silencing for mail that stays in the Inbox.
export async function applyInboxRules(messages, account, imapManager) {
  const none = () => ({ remaining: messages, mutedIds: new Set(), notifyMessages: [] });
  if (!messages.length) return none();

  let rules;
  try {
    rules = await getRulesForAccount(account.user_id, account.id);
  } catch (err) {
    console.error('inboxRules: failed to load rules:', err.message);
    return none();
  }
  if (!rules.length) return none();

  // If any rule matches on body, batch-fetch body_text from DB (it's not on the
  // parsed message object — it was stored to DB during processMsg).
  const needsBody = rules.some(r =>
    Array.isArray(r.conditions) && r.conditions.some(c => c?.field === 'body')
  );

  if (needsBody) {
    const ids = messages.map(m => m.id);
    try {
      const res = await query(
        'SELECT id, body_text, (body_html IS NOT NULL) AS has_html FROM messages WHERE id = ANY($1::uuid[])',
        [ids]
      );
      const byId = {};
      for (const row of res.rows) byId[row.id] = row;
      let unknown = 0;
      for (const msg of messages) {
        msg._bodyText = ruleBodyText(byId[msg.id]);
        if (msg._bodyText === null) unknown++;
      }
      if (unknown) {
        console.warn(`inboxRules: no text body for ${unknown} of ${messages.length} message(s) yet; body conditions will not match them`);
      }
    } catch (err) {
      console.error('inboxRules: failed to fetch body_text for rules:', err.message);
    }
  }

  // parsedHeaders is already present on each msg from messageParser.js — no DB
  // fetch needed; header conditions can use msg.parsedHeaders directly.

  // Lazy resolver cache shared across the message loop. Populated on first actual use
  // inside applyAction so resolvers are never called for actions that are deduped or
  // skipped, but results are reused across messages to avoid N+1 DB queries.
  // The folders a rule changed (#818): where each message it acted on was and is now, and the
  // folders labels were copied into (resolverCache.countFolders, see apply_label). Their counts
  // come from the server's STATUS, which otherwise reaches a folder only on its turn in the
  // rotation: 10-30 minutes on an account with a hundred folders, all that time without the badge
  // of the mail a rule filed there. A user's own move asks for them at once; so do the rules now.
  const countFolders = new Set();
  const resolverCache = { countFolders };

  const remaining = [...messages];
  const removedIds = new Set();
  // A failed forward leaves the source in place for an intentional retry or
  // manual recovery. Keep every destination action blocked so nothing moves,
  // archives, or deletes that source out from under recovery.
  const destinationBlockedIds = new Set();
  // IDs of remaining-in-INBOX messages that had mark_read applied by a rule.
  // Used by the caller to skip sound/toast/push for mail the user chose to silence.
  const mutedIds = new Set();
  // Messages a matching rule asked to be notified about, and those a rule deleted (never alerted).
  const notifyIds = new Set();
  const deletedIds = new Set();
  // The last rule that forwards or applies a label: moves from rules before it wait for it, so a
  // forward or a label is never attempted on mail already moved out, and its failure can keep it.
  const lastForwardRuleIndex = rules.reduce(
    (lastIndex, rule, index) =>
      Array.isArray(rule.actions) &&
      rule.actions.some(action => action?.type === 'forward' || action?.type === 'apply_label')
        ? index
        : lastIndex,
    -1
  );

  for (const msg of messages) {
    const deferredDestinations = [];
    let forwardBarrierPassed = lastForwardRuleIndex === -1;
    const startFolder = msg.folder;

    const executeNonForwardAction = async (action, ruleId, isDest) => {
      try {
        const wasUnread = !(msg.isRead ?? msg.is_read);
        const acted = await applyAction(
          action,
          msg,
          account,
          imapManager,
          ruleId,
          resolverCache
        );
        // Moved, archived or deleted, or unread mail marked read: the folder it left and the one
        // it is in. Only a real change, so a run over mail the rules already handled (mail already
        // read, already moved) asks for no count check; a label's folder is added in apply_label.
        if (acted === true || (action.type === 'mark_read' && wasUnread)) {
          if (startFolder) countFolders.add(startFolder);
          if (msg.folder) countFolders.add(msg.folder);
        }
        if (isDest && acted) removedIds.add(msg.id);
        if (action.type === 'delete' && acted) deletedIds.add(msg.id);
        // mark_read: add to mutedIds so caller suppresses sound/push.
        // star: intentionally NOT muted — a star-only rule should still alert.
        if (action.type === 'mark_read') mutedIds.add(msg.id);
      } catch (err) {
        console.error(`inboxRules: action ${action.type} failed for msg ${msg.id}:`, err.message);
      }
    };

    const flushDeferredDestinations = async () => {
      while (deferredDestinations.length) {
        const { action, ruleId } = deferredDestinations.shift();
        if (removedIds.has(msg.id) || destinationBlockedIds.has(msg.id)) continue;
        await executeNonForwardAction(action, ruleId, true);
      }
    };

    for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
      const rule = rules[ruleIndex];
      let matches;
      try {
        matches = evaluateRule(rule, msg);
      } catch (err) {
        console.error(`inboxRules: rule ${rule.id} evaluation error for msg ${msg.id}:`, err.message);
        if (!forwardBarrierPassed && ruleIndex === lastForwardRuleIndex) {
          forwardBarrierPassed = true;
          await flushDeferredDestinations();
        }
        continue;
      }
      if (!matches) {
        if (!forwardBarrierPassed && ruleIndex === lastForwardRuleIndex) {
          forwardBarrierPassed = true;
          await flushDeferredDestinations();
        }
        continue;
      }

      const actions = Array.isArray(rule.actions) ? rule.actions : [];

      // Forward first within the matching rule. A failed attempt does not stop
      // independent forwards or non-destination actions, but it permanently
      // blocks relocation of this source for the remainder of the batch.
      for (const action of actions.filter(action => action.type === 'forward')) {
        try {
          await applyAction(
            action,
            msg,
            account,
            imapManager,
            rule.id,
            resolverCache
          );
        } catch {
          destinationBlockedIds.add(msg.id);
          console.error('inboxRules: forward action failed; destination actions suppressed');
        }
      }

      // Then labels, still before anything can move the message. One that could not be applied
      // blocks every destination for this message, as a failed forward does: it stays in the
      // inbox for the next run to label.
      for (const action of actions.filter(action => action.type === 'apply_label')) {
        const label = typeof action.value === 'string' ? action.value.trim() : '';
        try {
          await applyAction(action, msg, account, imapManager, rule.id, resolverCache);
          noteLabelOutcome(resolverCache, rule.id, account.id, { label });
        } catch (err) {
          destinationBlockedIds.add(msg.id);
          noteLabelOutcome(resolverCache, rule.id, account.id, { error: err.message || 'Unknown error', subject: msg.subject, label });
          console.error(`inboxRules: label "${label}" failed for msg ${msg.id}; destination actions suppressed:`, err.message);
        }
      }

      // Once no later rule can run a forward, release destinations queued by
      // higher-priority rules before continuing this rule's ordinary actions.
      // A matching stop_processing rule also makes all later rules unreachable.
      if (
        !forwardBarrierPassed &&
        (ruleIndex === lastForwardRuleIndex || rule.stop_processing)
      ) {
        forwardBarrierPassed = true;
        await flushDeferredDestinations();
      }

      let destSeen = false;
      for (const action of actions.filter(action => action.type !== 'forward' && action.type !== 'apply_label')) {
        // "Notify me" does nothing to the message; it only marks it for an alert.
        if (action.type === 'notify') { notifyIds.add(msg.id); continue; }
        const isDest = action.type === 'move' || action.type === 'archive' || action.type === 'delete';
        if (isDest && destSeen) continue;
        // Skip destination actions for already-relocated messages — the source UID no
        // longer exists in its original folder. Non-destination actions (mark_read, star)
        // are allowed to continue: they use msg.id for the DB update and msg.folder/uid
        // is kept current after each move so setFlag and adjustFolderCounts target the
        // correct destination folder.
        if (isDest && removedIds.has(msg.id)) continue;
        if (isDest && destinationBlockedIds.has(msg.id)) continue;
        if (isDest) destSeen = true;
        if (isDest && !forwardBarrierPassed) {
          deferredDestinations.push({ action, ruleId: rule.id });
          continue;
        }
        await executeNonForwardAction(action, rule.id, isDest);
      }

      if (rule.stop_processing) break;
    }

    await flushDeferredDestinations();
  }

  await recordLabelOutcomes(rules, resolverCache);
  if (countFolders.size) imapManager.scheduleCountRefresh?.(account.id, [...countFolders]);

  // Asked for explicitly, so a notify rule's alert wins over a mark_read rule's silence.
  for (const id of notifyIds) mutedIds.delete(id);
  return {
    remaining: remaining.filter(m => !removedIds.has(m.id)),
    mutedIds,
    notifyMessages: messages.filter(m => notifyIds.has(m.id) && removedIds.has(m.id) && !deletedIds.has(m.id)),
  };
}

// What a sync alerts for (push, toast, sound) after the rules ran: new Inbox mail no rule silenced
// with mark_read, and mail a "Notify me" rule filed elsewhere (#588). `send` is whether there is
// anything to tell the client at all: new Inbox mail to list, or an alert.
//
// notificationsEnabled is the account's own toggle. When it is off, the account's new mail raises
// no alert on any channel — push, desktop and in-app toast all read this one list — while the
// inbox list, unread counts and rules keep working: `send` still fires so the client updates. An
// explicit "Notify me" rule still alerts (its matches arrive as notifyMessages), so a muted work
// account can still surface one specific sender.
export function newMailAlerts({ remaining, mutedIds = new Set(), notifyMessages = [], notificationsEnabled = true }) {
  const unmuted = notificationsEnabled ? remaining.filter(m => !mutedIds.has(m.id)) : [];
  const alertMessages = [...unmuted, ...notifyMessages];
  return { alertMessages, alertCount: alertMessages.length, send: remaining.length > 0 || notifyMessages.length > 0 };
}

// The Web Push payload for a sync's alerts. The notification's tag collapses arrivals into one
// card for the latest message. `messageId` is sent only when the push is about that one message,
// so the card's Mark as read / Archive buttons (#689) never act on one of several it summarizes.
export function newMailPushPayload(alertMessages, alertCount) {
  const latest = alertMessages[alertMessages.length - 1];
  const payload = {
    title: clip(latest.fromName || latest.fromEmail || 'New mail', PUSH_TITLE_CHARS),
    body: alertCount === 1 ? clip(latest.subject || '(no subject)', PUSH_BODY_CHARS) : `${alertCount} new messages`,
    icon: '/icon-512.png',
    badge: '/badge-96.png',
    // Fall back to the inbox if the id is somehow absent.
    url: latest.id ? `/?m=${latest.id}` : '/',
  };
  if (alertCount === 1 && latest.id) payload.messageId = latest.id;
  // Each message announced, with the folder it arrived in, so the service worker can tell when
  // they have all been read, archived or deleted and take the card down (#865). The newest last;
  // the oldest dropped first to keep the push well under the 4 KB push services accept. Measured
  // in UTF-8 bytes over the whole payload: a non-ASCII folder name or sender takes up to 3 bytes a
  // character, and a push over the limit is refused (413) and lost.
  const messages = alertMessages.filter(m => m.id && m.folder).map(m => ({ id: m.id, folder: m.folder }));
  const size = () => Buffer.byteLength(JSON.stringify({ ...payload, messages }), 'utf8');
  while (messages.length && size() > PUSH_PAYLOAD_BYTES) messages.shift();
  if (messages.length) payload.messages = messages;
  return payload;
}

// UTF-8 bytes the payload may take before the sender adds unreadCount; push services accept about
// 4 KB after encryption overhead. The title and body are clipped so they alone always fit with room.
const PUSH_PAYLOAD_BYTES = 3000;
const PUSH_TITLE_CHARS = 200;
const PUSH_BODY_CHARS = 300;

// Cuts by code point, so a clipped emoji or CJK character is never split in half.
function clip(text, max) {
  const chars = Array.from(String(text));
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

// Moves messages from blocked senders to trash before inbox rules run.
export async function applyBlockList(messages, account, imapManager) {
  if (!messages.length) return messages;

  let blockedRows;
  try {
    const res = await query(
      'SELECT email_address FROM block_list WHERE user_id = $1',
      [account.user_id]
    );
    blockedRows = res.rows;
  } catch (err) {
    console.error('blockList: failed to load:', err.message);
    return messages;
  }
  if (!blockedRows.length) return messages;

  const blockedSet = new Set(blockedRows.map(r => r.email_address.toLowerCase()));

  // Resolve trash folders once before iterating — avoids N+1 DB queries when many messages
  // are blocked in the same sync batch.
  let trashFolder, allTrashPaths;
  try {
    [trashFolder, allTrashPaths] = await Promise.all([
      resolveTrashFolder(account.id, account.folder_mappings),
      resolveAllTrashPaths(account.id, account.folder_mappings),
    ]);
  } catch (err) {
    console.error('blockList: failed to resolve trash folders:', err.message);
    return messages;
  }

  const remaining = [];
  for (const msg of messages) {
    if (!blockedSet.has((msg.fromEmail || '').toLowerCase())) {
      remaining.push(msg);
      continue;
    }
    try {
      const strategy = getDeleteStrategy(msg.folder, trashFolder, allTrashPaths);
      if (strategy.action === 'move') {
        imapManager._guardMoveUid(account.id, msg.folder, msg.uid);
        try {
          const result = await imapManager.bulkMoveMessages(account, [msg.uid], msg.folder, strategy.destination);
          if (!result.failed?.length) {
            const newUid = result.uidMap?.get(Number(msg.uid));
            const wasUnread = !(msg.isRead ?? msg.is_read);
            await adjustFolderCounts(account.id, msg.folder, -1, wasUnread ? -1 : 0);
            if (newUid) {
              await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [strategy.destination, newUid, msg.id]);
              adjustFolderCounts(account.id, strategy.destination, 1, wasUnread ? 1 : 0);
            } else {
              await dropMovedRow(imapManager, account, msg, strategy.destination);
            }
          } else {
            remaining.push(msg);
          }
        } finally {
          imapManager._unguardMoveUid(account.id, msg.folder, msg.uid);
        }
      } else if (strategy.action === 'expunge') {
        await imapManager.setFlag(account, msg.uid, msg.folder, '\\Deleted', true);
        await query('UPDATE messages SET is_deleted = true WHERE id = $1', [msg.id]);
        const wasUnread = !(msg.isRead ?? msg.is_read);
        adjustFolderCounts(account.id, msg.folder, -1, wasUnread ? -1 : 0);
      } else {
        remaining.push(msg);
      }
    } catch (err) {
      console.error(`blockList: failed to move msg ${msg.id}:`, err.message);
      remaining.push(msg);
    }
  }
  return remaining;
}

// The categories a set_category action may assign; the same set PATCH /messages/:id/category takes.
export const RULE_CATEGORIES = new Set(['primary', 'newsletter', 'promotion', 'automated', 'social']);

// After a move that named no new uid: the source uid can belong to another message in the
// destination (#665), so the row is dropped rather than kept on it, and a sync of the destination
// files the message under its real uid. The destination's counts come from that sync.
async function dropMovedRow(imapManager, account, msg, destination) {
  const dropped = await query('DELETE FROM messages WHERE id = $1 RETURNING *', [msg.id]);
  notifyMessageRowsDeleted(account, dropped.rows);
  rememberDroppedRows(destination, dropped?.rows);
  imapManager.syncFolderOnDemand(account, destination)
    .catch(err => console.warn(`inboxRules: sync of ${destination} after a move without a new uid failed: ${err.message}`));
}

async function applyAction(action, msg, account, imapManager, ruleId, resolverCache = {}) {
  switch (action.type) {
    case 'forward': {
      // Load this path only when a forward action actually runs. ruleForwarder
      // reaches SMTP/OAuth setup, which should not initialize for ordinary rule
      // evaluation or route validation.
      const { forwardRuleMessage } = await import('./ruleForwarder.js');
      return forwardRuleMessage({
        ruleId,
        message: msg,
        account,
        imapManager,
        recipient: action.value,
      });
    }

    case 'apply_label': {
      const name = typeof action.value === 'string' ? action.value.trim() : '';
      const nameError = labelNameError(name);
      if (nameError) throw new Error(nameError);
      if (msg.uid == null) throw new Error('its place on the mail server is not known yet');
      // The copy is recognized as already made by its Message-ID (labels.js), which a run of the
      // rules over the inbox does not load. Without one there is no telling, and copying again on
      // every run would pile up copies, so it is left unlabelled.
      let messageId = msg.message_id ?? msg.messageId;
      if (messageId === undefined) {
        const { rows } = await query('SELECT message_id FROM messages WHERE id = $1', [msg.id]);
        messageId = rows[0]?.message_id;
      }
      if (!messageId) throw new Error('it has no Message-ID, so MailFlow cannot tell whether it is already labelled');
      const folder = await labelFolderFor(imapManager, account, name, resolverCache);
      await applyLabel(imapManager, account, { uid: msg.uid, folder: msg.folder, message_id: messageId, account_id: account.id }, folder);
      resolverCache.countFolders?.add(folder);
      return false;
    }

    case 'set_category': {
      // A MailFlow-side label, no IMAP call. Rules run after the ingest classifier, so the rule's
      // category wins, and it is stored as chosen ('primary' included) so Recategorize and a
      // re-sync leave it alone (#489). Not a destination: the message stays where it is.
      if (!RULE_CATEGORIES.has(action.value)) return false;
      await query('UPDATE messages SET category = $1 WHERE id = $2', [action.value, msg.id]);
      msg.category = action.value;
      return false;
    }
    case 'mark_read': {
      await query(
        'UPDATE messages SET is_read = true, read_changed_at = NOW() WHERE id = $1',
        [msg.id]
      );
      if (msg.uid == null) {
        console.warn(`inboxRules: mark_read skipped for msg ${msg.id}: a move left its new uid unknown`);
        break;
      }
      imapManager.setFlag(account, msg.uid, msg.folder, '\\Seen', true).catch(err => {
        console.error('inboxRules: setFlag \\Seen failed:', err.message);
        // Durable retry so a later flag-sync pull can't silently revert the rule's effect.
        imapManager._enqueueFlagPush(account.id, msg.id, '\\Seen', true);
      });
      // msg.isRead (camelCase from parseMessage) and msg.is_read (snake_case in test
      // fixtures) both represent the pre-action read state; use whichever is present.
      const wasUnread = !(msg.isRead ?? msg.is_read);
      if (wasUnread) adjustFolderCounts(account.id, msg.folder, 0, -1);
      // Update in-memory state so subsequent actions in later rules (e.g. a move rule
      // at lower priority) see the correct read state and don't double-decrement the
      // unread count.
      msg.isRead = true;
      msg.is_read = true;
      break;
    }

    case 'star': {
      await query(
        'UPDATE messages SET is_starred = true, star_changed_at = NOW() WHERE id = $1',
        [msg.id]
      );
      if (msg.uid == null) {
        console.warn(`inboxRules: star skipped for msg ${msg.id}: a move left its new uid unknown`);
        break;
      }
      imapManager.setFlag(account, msg.uid, msg.folder, '\\Flagged', true).catch(err => {
        console.error('inboxRules: setFlag \\Flagged failed:', err.message);
        // Durable retry so a later flag-sync pull can't silently revert the rule's effect.
        imapManager._enqueueFlagPush(account.id, msg.id, '\\Flagged', true);
      });
      break;
    }

    case 'move': {
      const destFolder = action.value;
      if (!destFolder) return false;
      // Save source coordinates before the move so the finally block can unguard the
      // correct slot even after we update msg.folder/uid for subsequent rules.
      const srcFolder = msg.folder;
      const srcUid = msg.uid;
      if (srcUid == null) return false;
      // Guard the source UID before the IMAP move so reconcileDeletes cannot delete
      // the DB row if an EXPUNGE notification arrives while the move is in flight.
      imapManager._guardMoveUid(account.id, srcFolder, srcUid);
      try {
        // IMAP first — if the server-side move fails (throws or returns failed UIDs),
        // the error propagates to the caller so the DB is never updated. This prevents
        // a DB/IMAP split where the DB shows the message in destFolder but IMAP still
        // has it in INBOX, which caused the next sync to bounce the message back.
        const moveResult = await imapManager.bulkMoveMessages(account, [srcUid], srcFolder, destFolder);
        if (moveResult.failed?.length) throw new Error(`IMAP move to ${destFolder} failed for uid ${srcUid}`);
        // Update UID alongside folder. The IMAP MOVE assigns the message a new UID in
        // the destination folder. Without this, reconcileDeletes fires ~1.5 s later
        // (triggered by the EXPUNGE IDLE event), sees the old source UID absent from
        // the destination's server UID set, and deletes the DB row — silently losing
        // the message.
        const newUid = moveResult.uidMap?.get(Number(srcUid));
        const wasUnread = !(msg.isRead ?? msg.is_read);
        await adjustFolderCounts(account.id, srcFolder, -1, wasUnread ? -1 : 0);
        if (newUid) {
          await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [destFolder, newUid, msg.id]);
          adjustFolderCounts(account.id, destFolder, 1, wasUnread ? 1 : 0);
          // Update the in-memory msg so subsequent non-destination actions in later rules
          // (e.g. mark_read) target the correct destination folder and uid rather than
          // the now-stale INBOX values.
          msg.folder = destFolder;
          msg.uid = newUid;
        } else {
          await dropMovedRow(imapManager, account, msg, destFolder);
          msg.folder = destFolder;
          msg.uid = null;
        }
      } finally {
        imapManager._unguardMoveUid(account.id, srcFolder, srcUid);
      }
      return true;
    }

    case 'archive': {
      if (!resolverCache._archiveResolved) {
        resolverCache._archiveResolved = true;
        resolverCache.archiveFolder = await resolveArchiveFolder(account.id, account.folder_mappings);
        // Gmail's All Mail (special_use '\All') is excluded from sync/backfill and the
        // relocate guard (imapManager.js) — see mailUtils.js resolveArchiveFolder/isAllMailFolder.
        resolverCache.archiveIsAllMail = resolverCache.archiveFolder
          ? await isAllMailFolder(account.id, resolverCache.archiveFolder)
          : false;
      }
      const archiveFolder = resolverCache.archiveFolder;
      if (!archiveFolder) return false;
      const srcFolder = msg.folder;
      const srcUid = msg.uid;
      if (srcUid == null) return false;
      imapManager._guardMoveUid(account.id, srcFolder, srcUid);
      try {
        const archiveResult = await imapManager.bulkMoveMessages(account, [srcUid], srcFolder, archiveFolder);
        if (archiveResult.failed?.length) throw new Error(`IMAP archive failed for uid ${srcUid}`);
        const newArchiveUid = archiveResult.uidMap?.get(Number(srcUid));
        const wasUnread = !(msg.isRead ?? msg.is_read);
        let removedRows;
        if (resolverCache.archiveIsAllMail) {
          // No sync loop maintains a messages row filed under All Mail — the message
          // vanishes from our view instead of getting re-homed there (see mail.js bulk-archive).
          const deletedRows = await query('DELETE FROM messages WHERE id = $1 RETURNING account_id, folder, thread_key', [msg.id]);
          removedRows = deletedRows.rows;
        } else if (newArchiveUid) {
          await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [archiveFolder, newArchiveUid, msg.id]);
        } else {
          await adjustFolderCounts(account.id, srcFolder, -1, wasUnread ? -1 : 0);
          await dropMovedRow(imapManager, account, msg, archiveFolder);
        }
        if (resolverCache.archiveIsAllMail || newArchiveUid) await adjustFolderCounts(account.id, srcFolder, -1, wasUnread ? -1 : 0);
        if (removedRows) notifyMessageRowsDeleted(account, removedRows);
        if (!resolverCache.archiveIsAllMail && newArchiveUid) adjustFolderCounts(account.id, archiveFolder, 1, wasUnread ? 1 : 0);
        msg.folder = archiveFolder;
        msg.uid = newArchiveUid || null;
      } finally {
        imapManager._unguardMoveUid(account.id, srcFolder, srcUid);
      }
      return true;
    }

    case 'delete': {
      if (!resolverCache._trashResolved) {
        resolverCache._trashResolved = true;
        [resolverCache.trashFolder, resolverCache.allTrashPaths] = await Promise.all([
          resolveTrashFolder(account.id, account.folder_mappings),
          resolveAllTrashPaths(account.id, account.folder_mappings),
        ]);
      }
      const trashFolder = resolverCache.trashFolder;
      const allTrashPaths = resolverCache.allTrashPaths;
      const strategy = getDeleteStrategy(msg.folder, trashFolder, allTrashPaths);
      if (strategy.action === 'no_trash') return false;
      if (strategy.action === 'move') {
        const srcFolder = msg.folder;
        const srcUid = msg.uid;
        if (srcUid == null) return false;
        imapManager._guardMoveUid(account.id, srcFolder, srcUid);
        try {
          const deleteResult = await imapManager.bulkMoveMessages(account, [srcUid], srcFolder, strategy.destination);
          if (deleteResult.failed?.length) throw new Error(`IMAP delete-move failed for uid ${srcUid}`);
          const newDeleteUid = deleteResult.uidMap?.get(Number(srcUid));
          const wasUnread = !(msg.isRead ?? msg.is_read);
          await adjustFolderCounts(account.id, srcFolder, -1, wasUnread ? -1 : 0);
          if (newDeleteUid) {
            await query('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', [strategy.destination, newDeleteUid, msg.id]);
            adjustFolderCounts(account.id, strategy.destination, 1, wasUnread ? 1 : 0);
          } else {
            await dropMovedRow(imapManager, account, msg, strategy.destination);
          }
          msg.folder = strategy.destination;
          msg.uid = newDeleteUid || null;
        } finally {
          imapManager._unguardMoveUid(account.id, srcFolder, srcUid);
        }
      } else if (strategy.action === 'expunge') {
        if (msg.uid == null) return false;
        await imapManager.setFlag(account, msg.uid, msg.folder, '\\Deleted', true);
        await query('UPDATE messages SET is_deleted = true WHERE id = $1', [msg.id]);
        const wasUnread = !(msg.isRead ?? msg.is_read);
        adjustFolderCounts(account.id, msg.folder, -1, wasUnread ? -1 : 0);
      }
      return true;
    }
  }
}
