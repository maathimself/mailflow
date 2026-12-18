import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDelegationPill, buildInboxGtdIndicators, shouldShowInboxGtdMetadata } from './indicators.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-08-20T00:00:00.000Z');
const t = key => key;

describe('buildInboxGtdIndicators', () => {
  it('deduplicates valid states into canonical display order', () => {
    const result = buildInboxGtdIndicators({
      states: ['someday', 'watch', 'todo', 'watch', 'reference', 'delegated'],
      dates: {},
      date: null,
    }, t, NOW);

    assert.deepEqual(result.map(item => item.state), ['todo', 'watch', 'delegated', 'reference', 'someday']);
    assert.equal(result[0].label, 'gtd.state.todo');
  });

  it('shows whole-day aging for waiting states and turns stale after 14 days', () => {
    const fourteen = new Date(NOW - 14 * DAY).toISOString();
    const fifteen = new Date(NOW - 15 * DAY).toISOString();
    const result = buildInboxGtdIndicators({
      states: ['watch', 'delegated'],
      dates: { watch: fourteen, delegated: fifteen },
      date: fifteen,
    }, t, NOW);

    assert.deepEqual(result.map(item => ({ state: item.state, label: item.label, stale: item.stale })), [
      { state: 'watch', label: '⏱ 14d', stale: false },
      { state: 'delegated', label: '⏱ 15d', stale: true },
    ]);
    assert.notEqual(result[0].color, result[1].color);
  });

  it('uses a ten-day aging label without marking the waiting state stale', () => {
    const result = buildInboxGtdIndicators({
      states: ['watch'],
      dates: { watch: new Date(NOW - 10 * DAY).toISOString() },
    }, t, NOW);
    assert.equal(result[0].label, '⏱ 10d');
    assert.equal(result[0].stale, false);
  });

  it('preserves an explicit unknown waiting date instead of borrowing another state date', () => {
    const result = buildInboxGtdIndicators({
      states: ['watch', 'todo'],
      dates: { watch: null, todo: new Date(NOW - 20 * DAY).toISOString() },
      date: new Date(NOW - 20 * DAY).toISOString(),
    }, t, NOW);

    assert.equal(result.find(item => item.state === 'watch').label, 'gtd.state.watch');
    assert.equal(result.find(item => item.state === 'watch').stale, false);
  });

  it('returns no indicators for malformed metadata', () => {
    assert.deepEqual(buildInboxGtdIndicators(null, t, NOW), []);
    assert.deepEqual(buildInboxGtdIndicators({ states: 'todo' }, t, NOW), []);
    assert.deepEqual(buildInboxGtdIndicators({ states: ['invalid'] }, t, NOW), []);
  });
});

describe('shouldShowInboxGtdMetadata', () => {
  it('shows metadata in Inbox and active search results only', () => {
    assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'INBOX', searchQuery: '' }), true);
    assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'Sent', searchQuery: 'casey' }), true);
    assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'Sent', searchQuery: '' }), false);
    assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'Trash', searchQuery: '   ' }), false);
  });
});


it('keeps translated state identity accessible when age is the visible chip', () => {
  const t = (key, options) => key === 'gtd.oldestLabeledAge' ? `${options.state}: oldest labeled message ${options.count} days` : key;
  const result = buildInboxGtdIndicators({ states: ['watch'], dates: { watch: new Date(NOW - 15 * DAY).toISOString() } }, t, NOW);
  assert.equal(result[0].title, 'gtd.state.watch: oldest labeled message 15 days');
});

it('clamps future dates and ignores invalid dates for every waiting state', () => {
  for (const state of ['watch', 'delegated']) {
    for (let days = -20; days <= 30; days += 1) {
      const result = buildInboxGtdIndicators({ states: [state], dates: { [state]: new Date(NOW - days * DAY).toISOString() } }, t, NOW)[0];
      assert.equal(result.label, `⏱ ${Math.max(0, days)}d`);
      assert.equal(result.stale, days > 14);
    }
    assert.equal(buildInboxGtdIndicators({ states: [state], dates: { [state]: 'invalid' } }, t, NOW)[0].label, `gtd.state.${state}`);
  }
});


it('skips the hidden inbox pool while a GTD section tab is shown', () => {
  assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'INBOX', searchQuery: '', activeGtdTab: 'todo' }), false);
  assert.equal(shouldShowInboxGtdMetadata({ selectedFolder: 'INBOX', searchQuery: 'search', activeGtdTab: 'todo' }), true);
});

describe('buildDelegationPill', () => {
  const contact = { id: 'c1', name: 'Casey Lee', email: 'casey@example.invalid' };
  const delegated = (extra = {}) => ({
    states: ['delegated'], dates: { delegated: new Date(NOW - 3 * DAY).toISOString() },
    delegation: { contact, delegatedAt: new Date(NOW).toISOString() }, ...extra,
  });

  it('names the person with the chip day count, and the email as the tooltip source', () => {
    assert.deepEqual(buildDelegationPill(delegated(), NOW), { label: 'Casey Lee', email: 'casey@example.invalid', days: 3 });
  });

  it('falls back to the email when there is no name', () => {
    const pill = buildDelegationPill(delegated({ delegation: { contact: { id: 'c1', name: null, email: 'casey@example.invalid' } } }), NOW);
    assert.deepEqual(pill, { label: 'casey@example.invalid', email: 'casey@example.invalid', days: 3 });
  });

  it('shows no pill for a thread delegated to nobody, or with no record', () => {
    assert.equal(buildDelegationPill(delegated({ delegation: { contact: null, delegatedAt: null } }), NOW), null);
    assert.equal(buildDelegationPill(delegated({ delegation: null }), NOW), null);
    assert.equal(buildDelegationPill({ states: ['delegated'], dates: {} }, NOW), null);
    assert.equal(buildDelegationPill(null, NOW), null);
  });

  it('keeps the name and drops the age when the date cannot be read', () => {
    assert.equal(buildDelegationPill(delegated({ dates: { delegated: null } }), NOW).days, null);
    assert.equal(buildDelegationPill(delegated({ dates: { delegated: 'not a date' } }), NOW).days, null);
  });

  it('ages like the Delegated chip: from the oldest labeled message, not from the delegation', () => {
    const thirtyDaysOld = new Date(NOW - 30 * DAY).toISOString();
    const metadata = delegated({ dates: { delegated: thirtyDaysOld } });
    const chip = buildInboxGtdIndicators(metadata, t, NOW).find(item => item.state === 'delegated');
    assert.equal(chip.label, '⏱ 30d');
    assert.equal(buildDelegationPill(metadata, NOW).days, 30);
    const withoutStateDate = delegated({ dates: {}, date: thirtyDaysOld });
    assert.equal(buildDelegationPill(withoutStateDate, NOW).days, 30, 'the message date when no state date exists');
  });
});
