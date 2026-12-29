import { describe, it, expect, vi, beforeEach } from 'vitest';

// #938: a body or header condition MailFlow can't check never matches. Read as an empty string,
// "does not contain" matched every message whose body or headers weren't loaded.

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('../utils/mailUtils.js', () => ({
  resolveArchiveFolder: vi.fn(),
  isAllMailFolder: vi.fn(),
  resolveTrashFolder: vi.fn(),
  resolveAllTrashPaths: vi.fn(),
  getDeleteStrategy: vi.fn(),
  adjustFolderCounts: vi.fn(),
}));
vi.mock('./ruleForwarder.js', () => ({ forwardRuleMessage: vi.fn() }));

const { query } = await import('./db.js');
import { applyInboxRules, ruleBodyText } from './inboxRules.js';

const account = { id: 'acc-1', user_id: 'user-1', folder_mappings: {} };
const mkMsg = (overrides = {}) => ({
  id: 'msg-1', uid: 100, folder: 'INBOX', account_id: 'acc-1',
  fromEmail: 'sender@example.com', fromName: 'Sender',
  to: [], subject: 'Hello', is_read: false, hasAttachments: false,
  parsedHeaders: {},
  ...overrides,
});
const mkRule = (conditions, logic = 'AND') => ({
  id: 'rule-1', user_id: 'user-1', account_id: null, enabled: true,
  stop_processing: false, condition_logic: logic, conditions,
  actions: [{ type: 'move', value: 'INBOX/Filtered' }],
});
const mockImap = {
  bulkMoveMessages: vi.fn(),
  setFlag: vi.fn(),
  _guardMoveUid: vi.fn(),
  _unguardMoveUid: vi.fn(),
  syncFolderOnDemand: vi.fn(),
  scheduleCountRefresh: vi.fn(),
};

let rules, bodies;
beforeEach(() => {
  vi.clearAllMocks();
  rules = [];
  bodies = [];
  query.mockImplementation(async (sql) => {
    if (/FROM inbox_rules/i.test(sql)) return { rows: rules };
    if (sql.includes('SELECT id, body_text')) return { rows: bodies };
    return { rows: [] };
  });
  mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });
  mockImap.syncFolderOnDemand.mockResolvedValue(undefined);
});

const run = async (msg) => (await applyInboxRules([msg], account, mockImap)).remaining.length === 0;

const bodyNot = { field: 'body', operator: 'not_contains', value: 'zzz-not-there' };
const listNot = { field: 'header', headerName: 'List-Id', operator: 'not_contains', value: 'team.example' };

describe('body conditions (#938)', () => {
  it('does not match a message whose body has not been downloaded', async () => {
    rules = [mkRule([bodyNot])];
    bodies = [{ id: 'msg-1', body_text: null, has_html: false }];
    expect(await run(mkMsg())).toBe(false);
  });

  it('does not match when the body lookup finds no row or fails', async () => {
    rules = [mkRule([bodyNot])];
    bodies = [];
    expect(await run(mkMsg())).toBe(false);
    query.mockImplementation(async (sql) => {
      if (/FROM inbox_rules/i.test(sql)) return { rows: rules };
      if (sql.includes('SELECT id, body_text')) throw new Error('db down');
      return { rows: [] };
    });
    expect(await run(mkMsg())).toBe(false);
  });

  it('does not match an HTML-only message, whose text body is empty', async () => {
    rules = [mkRule([bodyNot])];
    bodies = [{ id: 'msg-1', body_text: '', has_html: true }];
    expect(await run(mkMsg())).toBe(false);
  });

  it('still decides a downloaded body both ways', async () => {
    rules = [mkRule([bodyNot])];
    bodies = [{ id: 'msg-1', body_text: 'hello there', has_html: true }];
    expect(await run(mkMsg())).toBe(true);
    bodies = [{ id: 'msg-1', body_text: 'it has zzz-not-there in it', has_html: false }];
    expect(await run(mkMsg())).toBe(false);
    bodies = [{ id: 'msg-1', body_text: '', has_html: false }]; // a downloaded empty body
    expect(await run(mkMsg())).toBe(true);
  });

  it('never lets a regex match an unknown body', async () => {
    rules = [mkRule([{ field: 'body', operator: 'regex', value: '^(?!.*secret)' }])];
    bodies = [{ id: 'msg-1', body_text: null, has_html: false }];
    expect(await run(mkMsg())).toBe(false);
  });

  it('fails an AND rule, and lets an OR rule match on another condition', async () => {
    const subject = { field: 'subject', operator: 'contains', value: 'Hello' };
    bodies = [{ id: 'msg-1', body_text: null, has_html: false }];
    rules = [mkRule([subject, bodyNot], 'AND')];
    expect(await run(mkMsg())).toBe(false);
    rules = [mkRule([subject, bodyNot], 'OR')];
    expect(await run(mkMsg())).toBe(true);
    rules = [mkRule([{ ...subject, value: 'Other' }, bodyNot], 'OR')];
    expect(await run(mkMsg())).toBe(false);
  });
});

describe('header conditions (#938)', () => {
  it('does not match when the headers were not loaded', async () => {
    rules = [mkRule([listNot])];
    expect(await run(mkMsg({ parsedHeaders: null }))).toBe(false);
    expect(await run(mkMsg({ parsedHeaders: undefined }))).toBe(false);
  });

  it('treats loaded headers without that field as known: "does not contain" is true', async () => {
    rules = [mkRule([listNot])];
    expect(await run(mkMsg({ parsedHeaders: { subject: 'Hello' } }))).toBe(true);
    expect(await run(mkMsg({ parsedHeaders: { 'list-id': '<x.team.example>' } }))).toBe(false);
    expect(await run(mkMsg({ parsedHeaders: { 'list-id': '<other.example>' } }))).toBe(true);
  });

  it('fails an AND rule, and lets an OR rule match on another condition', async () => {
    const from = { field: 'from', operator: 'contains', value: 'sender@' };
    rules = [mkRule([from, listNot], 'AND')];
    expect(await run(mkMsg({ parsedHeaders: null }))).toBe(false);
    rules = [mkRule([from, listNot], 'OR')];
    expect(await run(mkMsg({ parsedHeaders: null }))).toBe(true);
  });
});

describe('ruleBodyText', () => {
  it('tells a checkable body from one that is not', () => {
    expect(ruleBodyText(undefined)).toBe(null);
    expect(ruleBodyText({ body_text: null, has_html: false })).toBe(null);
    expect(ruleBodyText({ body_text: null, has_html: true })).toBe(null);
    expect(ruleBodyText({ body_text: '', has_html: true })).toBe(null);
    expect(ruleBodyText({ body_text: '', has_html: false })).toBe('');
    expect(ruleBodyText({ body_text: 'x', has_html: true })).toBe('x');
  });
});
