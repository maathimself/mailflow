import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
const {
  resolveArchiveFolder,
  isAllMailFolder,
  resolveTrashFolder,
  resolveAllTrashPaths,
  getDeleteStrategy,
  adjustFolderCounts,
} = await import('../utils/mailUtils.js');
const { forwardRuleMessage } = await import('./ruleForwarder.js');
import { applyInboxRules, newMailAlerts, newMailPushPayload } from './inboxRules.js';

const account = { id: 'acc-1', user_id: 'user-1', folder_mappings: {} };

const mkMsg = (overrides = {}) => ({
  id: 'msg-1', uid: 100, folder: 'INBOX', account_id: 'acc-1',
  fromEmail: 'sender@example.com', fromName: 'Sender',
  to: [], subject: 'Test', is_read: false, hasAttachments: false,
  parsedHeaders: {},
  ...overrides,
});

const mkRule = (actions, overrides = {}) => ({
  id: 'rule-1', user_id: 'user-1', account_id: null, enabled: true,
  stop_processing: false, condition_logic: 'AND',
  conditions: [{ field: 'from', operator: 'contains', value: 'sender@' }],
  actions,
  ...overrides,
});

const mockImap = {
  bulkMoveMessages: vi.fn(),
  setFlag: vi.fn(),
  _guardMoveUid: vi.fn(),
  _unguardMoveUid: vi.fn(),
  syncFolderOnDemand: vi.fn(),
  scheduleCountRefresh: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockImap.syncFolderOnDemand.mockResolvedValue(undefined);
  mockImap.setFlag.mockResolvedValue(undefined);
});

describe('applyInboxRules — forwarding', () => {
  it('forwards before moving and still removes the moved source from remaining', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Processed' },
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 200]]),
    });

    const message = mkMsg();
    const result = await applyInboxRules([message], account, mockImap);

    expect(forwardRuleMessage).toHaveBeenCalledWith({
      ruleId: rule.id,
      message,
      account,
      imapManager: mockImap,
      recipient: 'recipient@example.com',
    });
    expect(forwardRuleMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mockImap.bulkMoveMessages.mock.invocationCallOrder[0]);
    expect(result.remaining).toHaveLength(0);
  });

  it('suppresses destination actions across rules after forwarding fails', async () => {
    const rules = [
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
        { type: 'delete', value: '' },
      ], { id: 'rule-1' }),
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
        { type: 'mark_read', value: '' },
      ], { id: 'rule-2' }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockRejectedValue(
      new Error('SMTP rejected recipient@example.com with original body')
    );
    mockImap.setFlag.mockResolvedValue(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(mockImap.setFlag).toHaveBeenCalledWith(
        account,
        100,
        'INBOX',
        '\\Seen',
        true
      );
      expect(consoleError).toHaveBeenCalledWith(
        'inboxRules: forward action failed; destination actions suppressed'
      );
      const consoleOutput = consoleError.mock.calls
        .flat()
        .map(value => String(value))
        .join(' ');
      expect(consoleOutput).not.toContain('recipient@example.com');
      expect(consoleOutput).not.toContain('original body');
      expect(consoleOutput).not.toContain('SMTP rejected');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('preserves the source when another run still owns the pending forward', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Processed' },
      { type: 'forward', value: 'recipient@example.com' },
    ]);
    query.mockResolvedValueOnce({ rows: [rule] });
    forwardRuleMessage.mockRejectedValue(new Error('Forward delivery pending'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(forwardRuleMessage).toHaveBeenCalledTimes(1);
      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledWith(
        'inboxRules: forward action failed; destination actions suppressed'
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    ['move', { type: 'move', value: 'INBOX/Processed' }],
    ['archive', { type: 'archive', value: '' }],
    ['delete', { type: 'delete', value: '' }],
  ])(
    'runs a later failing forward before an earlier %s rule',
    async (_destinationType, destinationAction) => {
      const rules = [
        mkRule([destinationAction], { id: 'rule-destination' }),
        mkRule([
          { type: 'forward', value: 'recipient@example.com' },
        ], { id: 'rule-forward' }),
      ];
      query
        .mockResolvedValueOnce({ rows: rules })
        .mockResolvedValue({ rows: [] });
      forwardRuleMessage.mockRejectedValue(new Error('Forward delivery failed'));
      resolveArchiveFolder.mockResolvedValue('Archive');
      isAllMailFolder.mockResolvedValue(false);
      resolveTrashFolder.mockResolvedValue('Trash');
      resolveAllTrashPaths.mockResolvedValue(['Trash']);
      getDeleteStrategy.mockReturnValue({
        action: 'move',
        destination: 'Trash',
      });
      mockImap.bulkMoveMessages.mockResolvedValue({
        failed: [],
        uidMap: new Map([[100, 200]]),
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await applyInboxRules([mkMsg()], account, mockImap);

        expect(forwardRuleMessage).toHaveBeenCalledTimes(1);
        expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
        expect(resolveArchiveFolder).not.toHaveBeenCalled();
        expect(resolveTrashFolder).not.toHaveBeenCalled();
        expect(getDeleteStrategy).not.toHaveBeenCalled();
        expect(result.remaining).toHaveLength(1);
        expect(consoleError).toHaveBeenCalledWith(
          'inboxRules: forward action failed; destination actions suppressed'
        );
      } finally {
        consoleError.mockRestore();
      }
    }
  );

  it('runs a later successful forward before an earlier destination rule', async () => {
    const rules = [
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
      ], { id: 'rule-destination' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], { id: 'rule-forward' }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 200]]),
    });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(forwardRuleMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mockImap.bulkMoveMessages.mock.invocationCallOrder[0]);
    expect(result.remaining).toHaveLength(0);
  });

  it('attempts all matching forwards before suppressing destinations', async () => {
    const rules = [
      mkRule([
        { type: 'move', value: 'INBOX/Processed' },
      ], { id: 'rule-destination' }),
      mkRule([
        { type: 'forward', value: 'first@example.com' },
      ], { id: 'rule-forward-1' }),
      mkRule([
        { type: 'forward', value: 'second@example.com' },
      ], { id: 'rule-forward-2' }),
    ];
    query.mockResolvedValueOnce({ rows: rules });
    forwardRuleMessage
      .mockRejectedValueOnce(new Error('Forward delivery failed'))
      .mockResolvedValueOnce('sent');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await applyInboxRules([mkMsg()], account, mockImap);

      expect(forwardRuleMessage).toHaveBeenCalledTimes(2);
      expect(forwardRuleMessage.mock.calls.map(([input]) => input.ruleId))
        .toEqual(['rule-forward-1', 'rule-forward-2']);
      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
      expect(result.remaining).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not forward an unread rule after an earlier rule marks the message read', async () => {
    const rules = [
      mkRule([
        { type: 'mark_read', value: '' },
      ], { id: 'rule-mark-read' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], {
        id: 'rule-forward-unread',
        conditions: [{ field: 'read_status', value: 'unread' }],
      }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules(
      [mkMsg({ is_read: false })],
      account,
      mockImap
    );

    expect(forwardRuleMessage).not.toHaveBeenCalled();
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });

  it('forwards a read rule after an earlier rule marks the message read', async () => {
    const rules = [
      mkRule([
        { type: 'mark_read', value: '' },
      ], { id: 'rule-mark-read' }),
      mkRule([
        { type: 'forward', value: 'recipient@example.com' },
      ], {
        id: 'rule-forward-read',
        conditions: [{ field: 'read_status', value: 'read' }],
      }),
    ];
    query
      .mockResolvedValueOnce({ rows: rules })
      .mockResolvedValueOnce({ rows: [] });
    forwardRuleMessage.mockResolvedValue('sent');
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules(
      [mkMsg({ is_read: false })],
      account,
      mockImap
    );

    expect(forwardRuleMessage).toHaveBeenCalledWith(expect.objectContaining({
      ruleId: 'rule-forward-read',
      recipient: 'recipient@example.com',
    }));
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });
});

describe('applyInboxRules — blank condition value never matches', () => {
  it('does not fire a move rule when the condition value is an empty string', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { conditions: [{ field: 'from', operator: 'contains', value: '' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1); // message stays in inbox
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('does not fire a delete rule when the subject condition value is whitespace', async () => {
    const rule = mkRule(
      [{ type: 'delete', value: '' }],
      { conditions: [{ field: 'subject', operator: 'starts_with', value: '   ' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — read_status condition', () => {
  it('fires a read-matching rule when the message is read', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'read' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });
    query.mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledTimes(1);
    expect(result.remaining).toHaveLength(0);
  });

  it('does not fire a read-matching rule when the message is unread', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'read' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
    expect(result.remaining).toHaveLength(1);
  });

  it('fires an unread-matching rule when the message is unread', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Trash' }],
      { conditions: [{ field: 'read_status', value: 'unread' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });
    query.mockResolvedValue({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledTimes(1);
    expect(result.remaining).toHaveLength(0);
  });
});

describe('applyInboxRules — malformed condition does not abort other rules', () => {
  it('skips the malformed rule and still applies a subsequent valid rule', async () => {
    const badRule = {
      ...mkRule([{ type: 'mark_read', value: '' }], { id: 'rule-bad' }),
      conditions: [null], // null condition would throw in evaluateCondition
    };
    const goodRule = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-good', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [badRule, goodRule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });                    // UPDATE folder (move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    // good rule fired, message removed from inbox
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

describe('applyInboxRules — destination action no-ops do not remove message', () => {
  it('leaves message in inbox when move action has a blank destination', async () => {
    const rule = mkRule([{ type: 'move', value: '' }]);
    query.mockResolvedValueOnce({ rows: [rule] });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('leaves message in inbox when archive folder is not configured', async () => {
    const rule = mkRule([{ type: 'archive', value: '' }]);
    query.mockResolvedValueOnce({ rows: [rule] });
    resolveArchiveFolder.mockResolvedValue(null);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — archive to Gmail All Mail', () => {
  it('deletes the message row instead of re-homing it into the All Mail folder', async () => {
    const rule = mkRule([{ type: 'archive', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })                  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });                      // DELETE FROM messages
    resolveArchiveFolder.mockResolvedValue('[Gmail]/All Mail');
    isAllMailFolder.mockResolvedValue(true);
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message removed from inbox
    const deleteCall = query.mock.calls[1];
    expect(deleteCall[0]).toMatch(/DELETE FROM messages/);
    expect(deleteCall[1]).toEqual(['msg-1']);
    // Source folder count decrements; All Mail destination count is never touched.
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, -1);
    expect(adjustFolderCounts).toHaveBeenCalledTimes(1);
  });
});

describe('applyInboxRules — UID update after move', () => {
  it('updates both folder and uid when uidMap contains the new uid', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });       // UPDATE folder+uid (move)
    mockImap.bulkMoveMessages.mockResolvedValue({
      failed: [],
      uidMap: new Map([[100, 789]]),
    });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message removed from inbox
    const updateCall = query.mock.calls[1];
    expect(updateCall[0]).toMatch(/uid/i); // SQL includes uid update
    expect(updateCall[1]).toEqual(['INBOX/Work', 789, 'msg-1']);
  });

  // The source uid can belong to another message in the destination (#665), so the row is not
  // kept on it, and nothing later in the run acts on it.
  it.each([
    ['move', { type: 'move', value: 'INBOX/Work' }, 'INBOX/Work'],
    ['archive', { type: 'archive', value: '' }, 'Archive'],
    ['delete', { type: 'delete', value: '' }, 'Trash'],
  ])('a %s that names no new uid drops the row, pulls the destination, and a later mark_read or star flags nothing', async (_label, action, destination) => {
    resolveArchiveFolder.mockResolvedValue('Archive');
    isAllMailFolder.mockResolvedValue(false);
    resolveTrashFolder.mockResolvedValue('Trash');
    resolveAllTrashPaths.mockResolvedValue(['Trash']);
    getDeleteStrategy.mockReturnValue({ action: 'move', destination: 'Trash' });
    const rule = mkRule([action]);
    const later = { ...mkRule([{ type: 'mark_read', value: '' }, { type: 'star', value: '' }]), id: 'rule-2', priority: 2 };
    query.mockReset();
    query.mockImplementation(async (sql) => (sql.includes('FROM inbox_rules') ? { rows: [rule, later] } : { rows: [] }));
    mockImap.bulkMoveMessages.mockResolvedValue({ succeeded: [100], failed: [], uidMap: new Map() });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0);
    const sqls = query.mock.calls.map(([sql, params]) => [sql.replace(/\s+/g, ' ').trim(), params]);
    expect(sqls).toContainEqual(['DELETE FROM messages WHERE id = $1 RETURNING *', ['msg-1']]);
    expect(sqls.filter(([sql]) => sql.startsWith('UPDATE messages SET folder'))).toEqual([]);
    expect(mockImap.syncFolderOnDemand).toHaveBeenCalledWith(account, destination);
    expect(mockImap.setFlag).not.toHaveBeenCalled();
  });
});

// A message a move left without a known uid has no address on the server, so no move, archive or
// delete is attempted for it.
describe('applyInboxRules: a message with no known uid', () => {
  it.each([
    ['move', { type: 'move', value: 'INBOX/Work' }],
    ['archive', { type: 'archive', value: '' }],
    ['delete', { type: 'delete', value: '' }],
  ])('does not %s it', async (_label, action) => {
    resolveArchiveFolder.mockResolvedValue('Archive');
    isAllMailFolder.mockResolvedValue(false);
    resolveTrashFolder.mockResolvedValue('Trash');
    resolveAllTrashPaths.mockResolvedValue(['Trash']);
    getDeleteStrategy.mockReturnValue({ action: 'move', destination: 'Trash' });
    query.mockReset();
    query.mockImplementation(async (sql) => (sql.includes('FROM inbox_rules') ? { rows: [mkRule([action])] } : { rows: [] }));
    await applyInboxRules([mkMsg({ uid: null })], account, mockImap);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
    expect(mockImap._guardMoveUid).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — destination action deduplication', () => {
  it('executes only the first destination action when a legacy rule has move + archive', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Work' },
      { type: 'archive', value: '' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });       // UPDATE folder (move)
    // resolveArchiveFolder returns a valid path — if archive action ran it would
    // cause a second bulkMoveMessages call, making the assertion below fail
    resolveArchiveFolder.mockResolvedValue('Archive');
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Work');
  });

  it('executes only the first destination action when a legacy rule has move + delete', async () => {
    const rule = mkRule([
      { type: 'move', value: 'INBOX/Archive' },
      { type: 'delete', value: '' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Archive');
  });

  it('skips subsequent destination actions even when the first one fails', async () => {
    // If move fails due to a bad path, archive must not run as a silent fallback.
    const rule = mkRule([
      { type: 'move', value: 'INBOX/NonExistent' },
      { type: 'archive', value: '' },
    ]);
    query.mockResolvedValueOnce({ rows: [rule] });
    resolveArchiveFolder.mockResolvedValue('Archive');
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [100] }); // move fails

    await applyInboxRules([mkMsg()], account, mockImap);

    // move was attempted once and failed; archive must not have been attempted
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(resolveArchiveFolder).not.toHaveBeenCalled();
  });

  it('still executes non-destination actions alongside a destination action', async () => {
    const rule = mkRule([
      { type: 'mark_read', value: '' },
      { type: 'move', value: 'INBOX/Work' },
    ]);
    query
      .mockResolvedValueOnce({ rows: [rule] })  // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })        // UPDATE is_read (mark_read)
      .mockResolvedValueOnce({ rows: [] });        // UPDATE folder (move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg()], account, mockImap);

    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.setFlag).toHaveBeenCalledWith(account, 100, 'INBOX', '\\Seen', true);
  });
});

describe('applyInboxRules — already-relocated message skips subsequent rules', () => {
  it('does not apply a second MOVE rule after the first rule moved the message', async () => {
    const rule1 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'move', value: 'INBOX/Spam' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });              // UPDATE folder (rule1 move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    // message removed from remaining; second move never fired
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'INBOX/Work');
  });

  it('applies a subsequent mark_read rule even after an earlier rule moved the message', async () => {
    // Real-world scenario: rule 1 moves to a folder, rule 2 marks as read.
    // Both share the same condition. mark_read should still apply because it
    // operates on msg.id (not the stale INBOX uid) and is not a destination action.
    const rule1 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'mark_read', value: '' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })               // UPDATE folder+uid (rule1 move)
      .mockResolvedValueOnce({ rows: [] });               // UPDATE is_read (rule2 mark_read)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(0); // message still moved
    // mark_read DB update fired: third query call (after rules fetch + move update)
    expect(query).toHaveBeenCalledTimes(3);
    // setFlag targeted the NEW uid (200) in the destination folder (INBOX/Work)
    expect(mockImap.setFlag).toHaveBeenCalledWith(account, 200, 'INBOX/Work', '\\Seen', true);
  });

  it('does not double-decrement unread count when mark_read fires before move (reversed priority)', async () => {
    // Rule 1 (priority 0): mark_read. Rule 2 (priority 1): move.
    // mark_read must set msg.is_read = true in-memory so the subsequent move's
    // wasUnread check sees the updated state and does not decrement unread again.
    const rule1 = mkRule(
      [{ type: 'mark_read', value: '' }],
      { id: 'rule-1', stop_processing: false }
    );
    const rule2 = mkRule(
      [{ type: 'move', value: 'INBOX/Work' }],
      { id: 'rule-2', stop_processing: false }
    );
    query
      .mockResolvedValueOnce({ rows: [rule1, rule2] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] })               // UPDATE is_read (rule1 mark_read)
      .mockResolvedValueOnce({ rows: [] });               // UPDATE folder+uid (rule2 move)
    mockImap.setFlag.mockResolvedValue(undefined);
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    // mark_read should adjust INBOX unread (-1); move should NOT adjust unread again
    // because wasUnread is false after mark_read updated msg.is_read in-memory.
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', 0, -1);  // mark_read
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, 0);  // move source (no unread delta)
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 0); // move dest (no unread delta)
    expect(adjustFolderCounts).toHaveBeenCalledTimes(3);
  });
});

describe('applyInboxRules — mutedIds for mark_read', () => {
  it('adds message id to mutedIds when mark_read rule applies', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });     // UPDATE is_read
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1); // message stays in inbox
    expect(result.mutedIds.has('msg-1')).toBe(true);
  });

  it('does not add message id to mutedIds when only star rule applies', async () => {
    const rule = mkRule([{ type: 'star', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] }) // getRulesForAccount
      .mockResolvedValueOnce({ rows: [] });     // UPDATE is_starred
    mockImap.setFlag.mockResolvedValue(undefined);

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(result.mutedIds.has('msg-1')).toBe(false);
  });

  it('returns empty mutedIds when no rules match', async () => {
    query.mockResolvedValueOnce({ rows: [] }); // no rules

    const result = await applyInboxRules([mkMsg()], account, mockImap);

    expect(result.remaining).toHaveLength(1);
    expect(result.mutedIds.size).toBe(0);
  });
});

describe('applyInboxRules — adjustFolderCounts on action', () => {
  it('calls adjustFolderCounts for source and destination after a successful move', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    // unread message moved: source loses 1 total and 1 unread; dest gains 1 of each
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, -1);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 1);
  });

  it('calls adjustFolderCounts with zero unread delta when message is already read', async () => {
    const rule = mkRule([{ type: 'move', value: 'INBOX/Work' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });

    await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', -1, 0);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX/Work', 1, 0);
  });

  it('calls adjustFolderCounts with unread delta only for mark_read on an unread message', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg({ is_read: false })], account, mockImap);

    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'INBOX', 0, -1);
    expect(adjustFolderCounts).toHaveBeenCalledTimes(1);
  });

  it('does not call adjustFolderCounts for mark_read when message is already read', async () => {
    const rule = mkRule([{ type: 'mark_read', value: '' }]);
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.setFlag.mockResolvedValue(undefined);

    await applyInboxRules([mkMsg({ is_read: true })], account, mockImap);

    expect(adjustFolderCounts).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — asks the server for the counts of the folders it changed (#818)', () => {
  // clearAllMocks keeps queued answers; a rule that matched nothing leaves its second one behind.
  afterEach(() => {
    for (const m of [query, mockImap.bulkMoveMessages, resolveArchiveFolder, isAllMailFolder]) m.mockReset();
  });
  const run = async (actions, msgs = [mkMsg()]) => {
    query
      .mockResolvedValueOnce({ rows: [mkRule(actions)] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200], [101, 201]]) });
    return applyInboxRules(msgs, account, mockImap);
  };

  it('a move: the folder it left and the one it was filed in, once for the batch', async () => {
    await run([{ type: 'move', value: 'INBOX/Receipts' }], [mkMsg(), mkMsg({ id: 'msg-2', uid: 101 })]);
    expect(mockImap.scheduleCountRefresh).toHaveBeenCalledTimes(1);
    expect(mockImap.scheduleCountRefresh).toHaveBeenCalledWith('acc-1', ['INBOX', 'INBOX/Receipts']);
  });

  it('an archive: the inbox and the archive folder', async () => {
    resolveArchiveFolder.mockResolvedValue('Archive');
    isAllMailFolder.mockResolvedValue(false);
    await run([{ type: 'archive', value: '' }]);
    expect(mockImap.scheduleCountRefresh).toHaveBeenCalledWith('acc-1', ['INBOX', 'Archive']);
  });

  it('mark_read: the folder whose unread count it changed', async () => {
    await run([{ type: 'mark_read', value: '' }]);
    expect(mockImap.scheduleCountRefresh).toHaveBeenCalledWith('acc-1', ['INBOX']);
  });

  it('nothing when no rule matched, or a rule changed no count', async () => {
    query
      .mockResolvedValueOnce({ rows: [mkRule([{ type: 'move', value: 'INBOX/Receipts' }])] })
      .mockResolvedValueOnce({ rows: [] });
    await applyInboxRules([mkMsg({ fromEmail: 'someone-else@example.org', fromName: 'Else' })], account, mockImap);
    await run([{ type: 'star', value: '' }]);
    await run([{ type: 'set_category', value: 'promotions' }]);
    expect(mockImap.scheduleCountRefresh).not.toHaveBeenCalled();
  });

  it('nothing for mark_read on mail already read, as in a run of the rules over the inbox', async () => {
    await run([{ type: 'mark_read', value: '' }], [mkMsg({ isRead: true, is_read: true })]);
    expect(mockImap.scheduleCountRefresh).not.toHaveBeenCalled();
  });

  it('a failed move asks for nothing', async () => {
    query
      .mockResolvedValueOnce({ rows: [mkRule([{ type: 'move', value: 'INBOX/Receipts' }])] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [100], uidMap: new Map() });
    await applyInboxRules([mkMsg()], account, mockImap);
    expect(mockImap.scheduleCountRefresh).not.toHaveBeenCalled();
  });
});

describe('applyInboxRules — from not_contains requires both name and email to not match', () => {
  it('does not fire when email contains the value even if name does not', async () => {
    // Buggy OR semantics: name "Alice" doesn't contain "example.com", so the rule
    // would fire even though fromEmail does contain it. Correct AND semantics: neither
    // email NOR name must contain the value.
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'from', operator: 'not_contains', value: 'example.com' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const msg = mkMsg({ fromEmail: 'alice@example.com', fromName: 'Alice' });
    const result = await applyInboxRules([msg], account, mockImap);

    // email contains 'example.com' → condition false → no move
    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('fires when neither email nor name contains the value', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'from', operator: 'not_contains', value: 'example.com' }] }
    );
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const msg = mkMsg({ fromEmail: 'alice@other.net', fromName: 'Alice' });
    const result = await applyInboxRules([msg], account, mockImap);

    // neither field contains 'example.com' → condition true → move fires
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

describe('applyInboxRules — to not_contains requires all recipients to not match', () => {
  it('does not fire when any recipient address contains the value', async () => {
    // Buggy some() semantics: addr B doesn't contain 'filtered', so some() returns true
    // for that element → rule fires even though addr A does contain 'filtered'.
    // Correct every() semantics: ALL recipients must not contain the value.
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'to', operator: 'not_contains', value: 'filtered' }] }
    );
    query.mockResolvedValueOnce({ rows: [rule] });

    const msg = mkMsg({
      to: [
        { email: 'a@filtered.com', name: 'A' },
        { email: 'b@other.com', name: 'B' },
      ],
    });
    const result = await applyInboxRules([msg], account, mockImap);

    // addr A contains 'filtered' → condition false → no move
    expect(result.remaining).toHaveLength(1);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
  });

  it('fires when all recipients and their names do not contain the value', async () => {
    const rule = mkRule(
      [{ type: 'move', value: 'INBOX/Filtered' }],
      { conditions: [{ field: 'to', operator: 'not_contains', value: 'filtered' }] }
    );
    query
      .mockResolvedValueOnce({ rows: [rule] })
      .mockResolvedValueOnce({ rows: [] });
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map() });

    const msg = mkMsg({
      to: [
        { email: 'a@other.com', name: 'Alice' },
        { email: 'b@other.net', name: 'Bob' },
      ],
    });
    const result = await applyInboxRules([msg], account, mockImap);

    // no recipient contains 'filtered' → condition true → move fires
    expect(result.remaining).toHaveLength(0);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

describe('applyInboxRules — set_category (#489)', () => {
  it('stores the chosen category, Primary included, and leaves the message where it is', async () => {
    for (const category of ['automated', 'primary']) {
      vi.clearAllMocks();
      query
        .mockResolvedValueOnce({ rows: [mkRule([{ type: 'set_category', value: category }])] })
        .mockResolvedValueOnce({ rows: [] }); // UPDATE category
      const msg = mkMsg();
      const { remaining } = await applyInboxRules([msg], account, mockImap);
      expect(query).toHaveBeenLastCalledWith('UPDATE messages SET category = $1 WHERE id = $2', [category, 'msg-1']);
      expect(remaining).toEqual([msg]); // not a destination: still in the inbox
      expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
    }
  });

  it('ignores a category it does not know', async () => {
    query.mockResolvedValueOnce({ rows: [mkRule([{ type: 'set_category', value: 'spam' }])] });
    await applyInboxRules([mkMsg()], account, mockImap);
    expect(query).toHaveBeenCalledTimes(1); // only the rule load, no UPDATE
  });

  it('runs alongside a move in the same rule', async () => {
    query
      .mockResolvedValueOnce({ rows: [mkRule([{ type: 'set_category', value: 'newsletter' }, { type: 'move', value: 'INBOX/News' }])] })
      .mockResolvedValueOnce({ rows: [] })  // UPDATE category
      .mockResolvedValueOnce({ rows: [] }); // UPDATE folder (move)
    mockImap.bulkMoveMessages.mockResolvedValue({ failed: [] });
    await applyInboxRules([mkMsg()], account, mockImap);
    expect(query.mock.calls.some(([sql, params]) => /SET category/.test(sql) && params[0] === 'newsletter')).toBe(true);
    expect(mockImap.bulkMoveMessages).toHaveBeenCalledOnce();
  });
});

// "Notify me" (#588): a rule that files new mail out of the Inbox can still alert for it.
describe('applyInboxRules — notify', () => {
  const run = async (rules, { moveFails = false } = {}) => {
    query.mockResolvedValueOnce({ rows: rules }).mockResolvedValue({ rows: [] });
    resolveArchiveFolder.mockResolvedValue('Archive');
    isAllMailFolder.mockResolvedValue(false);
    resolveTrashFolder.mockResolvedValue('Trash');
    resolveAllTrashPaths.mockResolvedValue(['Trash']);
    getDeleteStrategy.mockReturnValue({ action: 'move', destination: 'Trash' });
    mockImap.setFlag.mockResolvedValue(undefined);
    mockImap.bulkMoveMessages.mockResolvedValue(moveFails
      ? { failed: [100], uidMap: new Map() }
      : { failed: [], uidMap: new Map([[100, 200]]) });
    return applyInboxRules([mkMsg()], account, mockImap);
  };

  it('alerts for mail it moved, in the folder it went to', async () => {
    const result = await run([mkRule([{ type: 'move', value: 'Shops/Coolblue' }, { type: 'notify' }])]);
    expect(result.remaining).toHaveLength(0);
    expect(result.notifyMessages.map(m => [m.id, m.folder])).toEqual([['msg-1', 'Shops/Coolblue']]);
  });

  it('alerts for mail it archived', async () => {
    const result = await run([mkRule([{ type: 'archive' }, { type: 'notify' }])]);
    expect(result.notifyMessages.map(m => m.id)).toEqual(['msg-1']);
  });

  it('never alerts for mail a rule deleted', async () => {
    const result = await run([mkRule([{ type: 'delete' }, { type: 'notify' }])]);
    expect(result.remaining).toHaveLength(0);
    expect(result.notifyMessages).toEqual([]);
  });

  it('a rule without it files mail silently, as before', async () => {
    const result = await run([mkRule([{ type: 'move', value: 'Shops/Coolblue' }])]);
    expect(result.notifyMessages).toEqual([]);
  });

  it('wins over a mark_read rule silencing mail that stays in the Inbox', async () => {
    const result = await run([mkRule([{ type: 'mark_read' }, { type: 'notify' }])]);
    expect(result.remaining.map(m => m.id)).toEqual(['msg-1']);
    expect(result.mutedIds.has('msg-1')).toBe(false);
    expect(result.notifyMessages).toEqual([], 'still in the Inbox: alerted as inbox mail');
  });

  it('counts when another matching rule does the moving', async () => {
    const result = await run([
      mkRule([{ type: 'notify' }], { id: 'rule-notify' }),
      mkRule([{ type: 'move', value: 'Shops/Coolblue' }], { id: 'rule-move' }),
    ]);
    expect(result.notifyMessages.map(m => m.id)).toEqual(['msg-1']);
  });

  it('a failed move leaves ordinary inbox mail, alerted as such', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await run([mkRule([{ type: 'move', value: 'Shops/Coolblue' }, { type: 'notify' }])], { moveFails: true });
      expect(result.remaining.map(m => m.id)).toEqual(['msg-1']);
      expect(result.notifyMessages).toEqual([]);
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it('does nothing to the message itself', async () => {
    const result = await run([mkRule([{ type: 'notify' }])]);
    expect(mockImap.bulkMoveMessages).not.toHaveBeenCalled();
    expect(mockImap.setFlag).not.toHaveBeenCalled();
    expect(result.remaining.map(m => m.id)).toEqual(['msg-1']);
  });
});

describe('newMailAlerts', () => {
  const a = { id: 'a' }, b = { id: 'b' }, filed = { id: 'f', folder: 'Shops' };
  it('alerts for inbox mail no rule silenced', () => {
    expect(newMailAlerts({ remaining: [a, b], mutedIds: new Set(['b']) })).toEqual({ alertMessages: [a], alertCount: 1, send: true });
  });
  it('alerts for mail a notify rule filed, even with no new inbox mail', () => {
    expect(newMailAlerts({ remaining: [], notifyMessages: [filed] })).toEqual({ alertMessages: [filed], alertCount: 1, send: true });
  });
  it('says nothing when there is neither', () => {
    expect(newMailAlerts({ remaining: [] })).toEqual({ alertMessages: [], alertCount: 0, send: false });
  });
  it('still lists silenced inbox mail, without an alert', () => {
    expect(newMailAlerts({ remaining: [a], mutedIds: new Set(['a']) })).toEqual({ alertMessages: [], alertCount: 0, send: true });
  });
  it('raises no alert for a muted account, but still lists the mail', () => {
    expect(newMailAlerts({ remaining: [a, b], notificationsEnabled: false })).toEqual({ alertMessages: [], alertCount: 0, send: true });
  });
  it('still alerts a muted account for mail a notify rule filed', () => {
    expect(newMailAlerts({ remaining: [a], notifyMessages: [filed], notificationsEnabled: false })).toEqual({ alertMessages: [filed], alertCount: 1, send: true });
  });
});

describe('newMailPushPayload', () => {
  const a = { id: '11111111-1111-4111-8111-111111111111', fromName: 'Ann', fromEmail: 'ann@x', subject: 'Hi' };
  const b = { id: '22222222-2222-4222-8222-222222222222', fromName: '', fromEmail: 'bob@x', subject: '' };

  it('names the one message a single alert is about, so its card can act on it', () => {
    expect(newMailPushPayload([a], 1)).toEqual({
      title: 'Ann', body: 'Hi', icon: '/icon-512.png', badge: '/badge-96.png',
      url: `/?m=${a.id}`, messageId: a.id,
    });
  });

  it('leaves the id out of a card that summarizes several messages', () => {
    const payload = newMailPushPayload([a, b], 2);
    expect(payload).toMatchObject({ title: 'bob@x', body: '2 new messages', url: `/?m=${b.id}` });
    expect(payload).not.toHaveProperty('messageId');
  });

  it('falls back to the inbox without an id', () => {
    const payload = newMailPushPayload([{ subject: '' }], 1);
    expect(payload).toMatchObject({ title: 'New mail', body: '(no subject)', url: '/' });
    expect(payload).not.toHaveProperty('messageId');
  });
  // #865: the card comes down once these are read, archived, moved or deleted.
  it('lists each message announced with the folder it arrived in, the newest last', () => {
    const payload = newMailPushPayload([{ ...a, folder: 'INBOX' }, { ...b, folder: 'Receipts' }], 2);
    expect(payload.messages).toEqual([{ id: a.id, folder: 'INBOX' }, { id: b.id, folder: 'Receipts' }]);
  });

  it('drops the oldest from the list rather than outgrow what a push may carry', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, folder: 'INBOX', fromName: 'Ann', subject: 'Hi',
    }));
    const payload = newMailPushPayload(many, many.length);
    expect(JSON.stringify(payload).length).toBeLessThan(3000);
    expect(payload.messages.length).toBeGreaterThan(20);
    expect(payload.messages.at(-1).id).toBe(many.at(-1).id);
    expect(payload.body).toBe('200 new messages');
  });

  it('stays under the push limit in bytes with a long sender and non-ASCII folder names', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, folder: '受信トレイ/請求書と領収書',
      fromName: '山'.repeat(1500), subject: 'Hi',
    }));
    const payload = newMailPushPayload(many, many.length);
    expect(Buffer.byteLength(JSON.stringify({ ...payload, unreadCount: 99999 }), 'utf8')).toBeLessThanOrEqual(3100);
    expect(Array.from(payload.title)).toHaveLength(200);
    expect(payload.title.endsWith('…')).toBe(true);
    expect(payload.messages.length).toBeGreaterThan(0);
    expect(payload.messages.at(-1).id).toBe(many.at(-1).id);
  });

  it('clips a very long subject without splitting a character', () => {
    const payload = newMailPushPayload([{ ...a, subject: '😀'.repeat(1000) }], 1);
    expect(Array.from(payload.body)).toHaveLength(300);
    expect(payload.body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(newMailPushPayload([a], 1).title).toBe('Ann');
  });
});
