# MailFlow plugins

MailFlow features can live as **plugins**: self-contained modules that talk to core only through a
fixed, reviewed capability surface. **GTD** (`gtd/`) is the reference plugin and the first fully
extracted one.

The point of the boundary is trust: a plugin **cannot** reach into core, the mail engine, the
database, the network, or other users' data — so a plugin change can be reviewed for *feature
correctness*, not for whether it could compromise the app. That's what lets a contributor own a
plugin without a deep security review of every PR.

Two tiers (conceptual): **Tier-1** = trusted, in-repo (like GTD today); **Tier-2** = untrusted /
third-party. Both use the *same* capability surface — GTD was migrated fully onto it so the surface
is proven.

---

## Where things live

| | Path |
|---|---|
| Backend plugin code | `backend/src/plugins/<name>/` |
| Backend capability surface (the ONLY core import a plugin may use) | `backend/src/plugins/api.js` |
| Import-boundary lint rule | `backend/eslint.plugins-boundary.js` (`npm run lint:plugins`) |
| Frontend plugin code | `frontend/src/plugins/<name>/` |
| Frontend slot registry | `frontend/src/plugins/registry.js`, `PluginSlot.jsx`, `events.js` |

---

## Backend

### The rule

A file under `src/plugins/<name>/` may import **only**:
- `../api.js` (the capability surface), and
- its own siblings inside `src/plugins/<name>/`.

It may **not** import `../../services`, `../../utils`, `../../routes`, `../../middleware`,
`../../index`, or platform internals (`../registry.js`, `../storage.js`, …). This is enforced by
`eslint.plugins-boundary.js`. At runtime a plugin's hooks receive a **bounded engine facade**
(`mailEngineFacade.js`), never the raw mail engine.

Run it locally:

```bash
cd backend
npm run lint:plugins   # boundary check — must be 0 violations
npm run lint           # normal lint
npm test               # full suite
```

### Capability surface (`api.js`)

Everything a plugin may do, grouped:

- **Labels (read):** `listThreadHeadsByLabels`, `getLabelMetadata` (up to 100 account-scoped row IDs; live thread/message copies and oldest message date per folder), `notifyOnLabelTouch`, `hasMessageCopy` (checks one copy on the server), `isLabelStoreAccount` (Gmail: folders are labels), `supportsUidPlus` (whether a move names the new uid; false when unknown)
- **Labels (write):** `applyLabel`, `removeLabel`, `markThreadRead`, `markCopySeen`, `ensureLabelFolders`, `resolveLabelCopyUid`
- **Archive:** `archiveInboxCopy`
- **Realtime:** `broadcast` (scoped to one user)
- **Summarize:** `summarizeMessage({ userId, … })`, `summarizeAvailable(userId)` (both fail closed when the AI provider or summaries are off, or AI is turned off for that user)
- **Per-plugin storage:** `storage.*` (the `plugin_data` table — KV + blobs, owner-scoped, cascade-cleaned). `storage.getValues(pluginId, keys)` reads many keys in one query. `storage.listKeys(pluginId, prefix, ownerId)` and `storage.deleteByPrefix(pluginId, prefix)` refuse any prefix that does not start `<kind>:<accountId>:`, so a bug cannot list or delete every user's keys; `deleteByPrefix` returns the number deleted
- **Per-account plugin config:** `getAccountConfig`, `setAccountConfig` (the `plugin_account_config` table)
- **Per-message annotations:** `getMessageAnnotations`, `setMessageAnnotation` (namespaced `messages.plugin_annotations`)
- **Activation:** `isPluginActivated`, `isPluginActivatedForAccount`
- **Logging:** `logger` · **Auth middleware:** `requireAuth` · **Folder resolution:** `resolveAllDraftsPaths`, `resolveAllTrashPaths`, `resolveAllSpamPaths`
- **Ownership-scoped mail/account reads:** `loadOwnedMessage`, `getOwnedAccount`, `listUserAccounts`, `getAccountAddresses`, `getMessagesByThreadKeys`, `getMessageCopyFolders`, `getMessageFields`, the thread-key resolvers, `folderCacheMatchesServer(accountId, folder)` (whether the folder's cached rows number what the server last reported; false with no sample, and equal counts do not prove equal UID sets), …

If you need something not here, **don't reach around the boundary** — ask, and we add a reviewed
capability to `api.js`. That's a small, deliberate core change; the boundary stays intact.

### Manifest + registration

A plugin exports a manifest (see `gtd/index.js`): `{ id, name, version, tier, router?, hooks?, sync? }`.
Core mounts the router and fires the hooks through the registry — core never calls a plugin directly.
`hooks` are the plugin's halves of generic core events (e.g. `inboxIngest`, `afterLabelCopy`,
`onSentMessage`, `validateAccountSettings`, `enrichAccount`, …); `sync` is an optional periodic tick.
`messageRowsDeleted` receives `{ account, folder, threadKeys, purged? }` after explicit cached-message
removals commit, including reconciliation, UIDVALIDITY purges, folder cleanup, labels, drafts,
and physical row deletions from user/rule actions. Soft deletion (`is_deleted = true`) retains
the cached row and is reported only when that row is physically removed. Keys come from deleted rows, grouped and deduplicated per account/folder;
`account` includes its `id` and owning `user_id` (batch actions may supply only those fields). An atomic relocation that reinserts the same logical copy
is not a removal. A key means a row for that thread left the folder; the thread may still have other
rows there (for example, a UIDPLUS move replaces a stale destination row), so check before cleaning up.
Associated count adjustments/recounts settle before notifications; a failed count write is
logged and the committed deletion is still dispatched. Dispatch is nonblocking; plugin failures are logged.
`afterLabelRemove` retains its separate contract and includes the removed copy’s `threadKey`.
`purged: true` marks rows the same sync re-adds, including UIDVALIDITY purges and refused-removal evictions.
Account/user FK cascades are whole-parent lifecycle operations outside this row hook.
`onAccountDelete` receives `{ accountId, userId }` after an account is removed; account-scoped
`plugin_data` keys do not cascade with it, so a plugin deletes them there with `deleteByPrefix`.
On a non-UIDPLUS COPY, `afterLabelCopy` receives `destinationSync`, core's single fresh
post-copy completion promise. It rejects on timeout or sync failure, so GTD refreshes/re-evaluates
the copied thread only after successful sync.
`syncFolderOnDemand(account, folder, { freshAfterActive: true })` requests a new pass after an
older folder sync settles, for example after a non-UIDPLUS COPY. Waiting on an active owner is
bounded to 30 seconds; timeout and sync failure are logged and reject the promise without
releasing a still-running owner's claim or
starting a competing pass. Retries can sync only after the active claim releases; a
never-released claim requires owner cleanup or restart.

### Data

No plugin-specific columns/tables in core. Plugin data lives in generic stores: `plugin_data`
(KV/blobs), `plugin_account_config` (per-account config), `messages.plugin_annotations` (per-message,
namespaced by plugin id). `plugin_account_config` cascades with its account and annotations
with their message row. `plugin_data.owner_id` refers to a user, so user-owned entries cascade
on user deletion; account removal does not cascade account-scoped keys in `plugin_data`, which is
what `onAccountDelete` is for.

---

## Frontend

Core carries no plugin-specific UI code. A plugin registers into a small in-process registry
(imported once at startup via `frontend/src/plugins/index.js`), activation-gated on
`store.enabledPlugins`:

- `registerSlot(name, { pluginId, isActive?, render })` — render UI at a core seam (`right-sidebar`,
  `settings-categories`, `row-hover-action`, …). Rendered with `<PluginSlot>` / `usePluginSlot`.
- `registerCollector(name, { pluginId, build })` — contribute descriptor arrays core renders with its
  own chrome (e.g. context-menu items). Read with `usePluginCollected`.
- `registerRuntime({ pluginId, component })` — a headless component (renders null) that runs
  background effects/subscriptions only while the plugin is activated.
- `registerWsHandler(type, { pluginId, handler })` / `registerReconnectHandler(...)` — handle WS
  message types core doesn't, and resync on reconnect.
- `registerPluginMeta(pluginId, meta)` — static metadata (e.g. where the plugin's settings live).

The `compose-actions` slot appears in the rich-text toolbar's More submenu and the plain-text
action strip. Its context exposes `{ editor, sessionId, disabled, htmlMode, plaintextEmail,
isMobile, captureSelection, getContent, getSubject, getRecipients, insertContent }`. Capture the selection
before opening a picker. `getContent(selection)` reads selected HTML or the body if nothing is
selected. `insertContent(html, selection, { subject })` sanitizes and inserts content and optionally
fills an empty subject. Async pickers must discard results when unmounted or when `sessionId` changes.
Reusable content editors can use `ComposeContentEditor` and its optional
`renderActions({ disabled, captureSelection, insertText })` for editor-specific controls.

The `compose-observers` slot stays mounted when toolbar menus close. Its context also exposes
`getBody()` and `transformContent({ text, html, subject })` to transform the current content without
replacing intervening edits. Rich-text transforms retain marks and map the selection without taking
focus. `getRecipients({ committedOnly: true })` excludes unfinished recipient input. Observers must
cancel stale work on recipient/session changes, deactivation, and unmount; they never run from Send.

Templates is a bundled, per-user opt-in snippet library managed from the composer. Records have
a name, optional subject, and HTML body and use private `storage.put` / `storage.listValues(pluginId, ownerId)`.
The plugin fills date tokens (`date.date`, `date.longDate`, `date.dateTime`, `date.month`) and
contact-name tokens (`contact.fullName`, `contact.givenName`, `contact.surname`) when a snippet
is inserted, including tokens in its subject. Remaining contact-name tokens also fill after the
first To recipient is committed, so writing the recipient last works. Existing text and edits are
preserved, and Undo is not automatically filled again. Existing composer subjects are preserved on insertion. Contact
lookup matches the first To recipient's email exactly against the existing
contacts API. Missing values and custom placeholders remain visible. Substitution is limited to
HTML text nodes so names cannot become markup or URL attributes. No send or sync hooks are used.

The neutral `message-row-meta` slot receives `{ message }` on ordinary flat and threaded rows.
GTD fills it for inbox/search with its own metadata endpoint, account gating and state chips;
core message queries remain plugin-agnostic. Waiting ages use the oldest labeled message date,
not a classification timestamp. GTD batches row IDs per account, refreshes after mutations and
realtime events, and clears its cache when the plugin or session ends.

The neutral `gtd-entry-meta` slot receives `{ message }` on the rail and GTD tab rows, which are
shared by both surfaces; GTD fills it with the delegate pill. The `context-menu-actions` context
carries `targetMessageIds`, the rows a menu pick acts on: the whole selection when the right-clicked
row is one of several selected rows on screen, else the clicked message alone. GTD's Delegated
entry delegates all of them to one person.

GTD records who a thread was delegated to under `delegation:<accountId>:<threadKey>`, owned by the
user, as `{ version: 1, contact: { id, name, email } | null, delegatedAt }`. Readers skip unknown versions and cleanup preserves records with unreadable timestamps. `POST /api/gtd/delegations
{ messageIds, contact }` delegates 1 to 100 messages to one contact or to nobody (`null`) and
answers `{ results }` with one `{ messageId, accountId, threadKey, ok, delegation, sourceRemoved, undoToken }` or `{ messageId, ok:
false, error, rolledBack? }` per message; a retry is safe. The metadata endpoint returns each
delegated row's `delegation`, or `null`. A record goes when the thread's last Delegated copy does
(`afterLabelRemove`, `messageRowsDeleted`, or the tick's sweep once the folder cache matches the
server) and when its account is removed.

**Caveat — the one place core still knows about GTD:** the inbox pill-tab strip (Inbox/Todo/Waiting/…)
in `MessageList.jsx` is interleaved with the core *category* tabs (shared tab strip + active-tab
state + list-body swap), so it isn't behind a slot yet. Changes there still touch core. Everything
else (right sidebar, context menu, row actions, settings, WS, the sections fetch) is fully behind the
registry. There's no import-boundary lint on the frontend — but a frontend plugin's blast radius is
one user's own browser (never the server or other users), so it's reviewed lightly.

---

## Contributing to a plugin

- Work inside `plugins/<name>/`. Keep `npm run lint:plugins` at 0 violations.
- Need a new capability? Open an issue/PR describing it — core adds it to `api.js`.
- GTD is per-user opt-in (Settings → Plugins), off by default.
