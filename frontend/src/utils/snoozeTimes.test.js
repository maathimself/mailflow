// The custom snooze picker's dates in the browser's own zone, across the UTC midnight: west of
// UTC the UTC date is already tomorrow in the evening, east of it still yesterday in the morning.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { SNOOZE_DEFAULT_TIME, snoozeCustomUntil, snoozeDefaultDate, snoozeMaxDate, snoozeMinDate, snoozeTooFar, nextWeekStart, firstDayOfWeek } from './snoozeTimes.js';
import { localDateValue } from './scheduleTimes.js';

const originalTz = process.env.TZ;
afterEach(() => { process.env.TZ = originalTz; });

function inZone(zone, run) {
  process.env.TZ = zone;
  return run();
}

describe('custom snooze picker', () => {
  test('in the evening in Los Angeles, the earliest date is today there, not the UTC date', () => inZone('America/Los_Angeles', () => {
    // Saturday, Oct 24, 2026, 21:30 PDT is Sunday, Oct 25 in UTC.
    const now = new Date('2026-10-25T04:30:00Z');
    assert.equal(now.toISOString().slice(0, 10), '2026-10-25', 'precondition: the UTC date is tomorrow');
    assert.equal(snoozeMinDate(now), '2026-10-24');
    assert.equal(snoozeDefaultDate(now), '2026-10-25');
  }));

  test('in the morning in Tokyo, the earliest date is today there, not yesterday', () => inZone('Asia/Tokyo', () => {
    // Sunday, Oct 25, 2026, 07:15 JST is still Saturday, Oct 24 in UTC.
    const now = new Date('2026-10-24T22:15:00Z');
    assert.equal(now.toISOString().slice(0, 10), '2026-10-24', 'precondition: the UTC date is yesterday');
    assert.equal(snoozeMinDate(now), '2026-10-25');
    assert.equal(snoozeDefaultDate(now), '2026-10-26');
  }));

  test('the default date rolls over the end of a month and a year', () => inZone('America/Los_Angeles', () => {
    assert.equal(snoozeDefaultDate(new Date('2027-01-01T07:00:00Z')), '2027-01-01');
    assert.equal(snoozeDefaultDate(new Date('2026-11-01T06:30:00Z')), '2026-11-01');
  }));

  test('the picked date and time are local time in Los Angeles', () => inZone('America/Los_Angeles', () => {
    assert.equal(snoozeCustomUntil('2026-10-24', '22:00').toISOString(), '2026-10-25T05:00:00.000Z');
    assert.equal(snoozeCustomUntil('2026-10-25', SNOOZE_DEFAULT_TIME).toISOString(), '2026-10-25T16:00:00.000Z');
  }));

  test('the picked date and time are local time in Tokyo', () => inZone('Asia/Tokyo', () => {
    assert.equal(snoozeCustomUntil('2026-10-25', '08:00').toISOString(), '2026-10-24T23:00:00.000Z');
  }));

  test('a missing or impossible date resolves to nothing', () => {
    assert.equal(snoozeCustomUntil('', '09:00'), null);
    assert.equal(snoozeCustomUntil('2026-02-30', '09:00'), null);
    assert.equal(snoozeCustomUntil('2026-10-25', ''), null);
  });
});

// #852: snoozing for months was refused at 30 days. The limit is now a year, as for Send later.
describe('snooze limit', () => {
  const now = new Date(2026, 11, 7, 10, 0);
  test('the picker reaches a year ahead, one day inside the server limit', () => {
    assert.equal(snoozeMaxDate(now), localDateValue(new Date(2027, 11, 7)));
  });
  test('any time on the last date the picker offers is within the limit', () => {
    assert.equal(snoozeTooFar(snoozeCustomUntil(snoozeMaxDate(now), '23:59'), now), false);
  });
  test('eleven months is fine; past a year is too far', () => {
    assert.equal(snoozeTooFar(new Date(2027, 10, 7, 9, 0), now), false);
    assert.equal(snoozeTooFar(new Date(2027, 11, 9, 9, 0), now), true);
    assert.equal(snoozeTooFar(null, now), false);
  });
});

describe('Next week (#924)', () => {
  const at = (y, m, d, h = 14) => new Date(y, m - 1, d, h, 0, 0, 0);
  const ymdh = date => [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];

  test('is 9:00 on the first day of the coming week, not the same weekday a week on', () => {
    // Sunday, December 20, 2026, as in the report: Monday the 21st where the week starts on Monday.
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 20), 1)), [2026, 12, 21, 9, 0]);
    // A Friday goes to the Monday after.
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 18), 1)), [2026, 12, 21, 9, 0]);
    // On the first day itself, a week later.
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 21, 8), 1)), [2026, 12, 28, 9, 0]);
    // Where the week starts on Sunday, Sunday the 20th goes to Sunday the 27th, Saturday to the next day.
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 20), 0)), [2026, 12, 27, 9, 0]);
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 19), 0)), [2026, 12, 20, 9, 0]);
    // Across a month and a year.
    assert.deepEqual(ymdh(nextWeekStart(at(2026, 12, 31), 1)), [2027, 1, 4, 9, 0]);
  });

  test('reads the week start from the browser locale, its likely region when it names none', () => {
    assert.equal(firstDayOfWeek('fr-FR'), 1);
    assert.equal(firstDayOfWeek('fr'), 1);
    assert.equal(firstDayOfWeek('en-US'), 0);
    assert.equal(firstDayOfWeek('en'), 0);
    assert.equal(firstDayOfWeek('en-GB'), 1);
    assert.equal(firstDayOfWeek('de'), 1);
    assert.equal(firstDayOfWeek('pt-BR'), 0);
    assert.equal(firstDayOfWeek('ar-EG'), 6);
    assert.equal(firstDayOfWeek('not a locale!'), 1);
    assert.equal(firstDayOfWeek(undefined), 0);
  });

  test('falls back to its own region table where the browser reports no week data (Firefox)', () => {
    const proto = Intl.Locale.prototype;
    const saved = Object.getOwnPropertyDescriptor(proto, 'getWeekInfo');
    const savedProp = Object.getOwnPropertyDescriptor(proto, 'weekInfo');
    try {
      if (saved) delete proto.getWeekInfo;
      if (savedProp) delete proto.weekInfo;
      assert.equal(typeof new Intl.Locale('fr').getWeekInfo, 'undefined');
      for (const [locale, day] of [['fr-FR', 1], ['fr', 1], ['en', 0], ['en-GB', 1], ['ja', 0], ['ar-EG', 6], ['ar-AE', 1], ['dv-MV', 5], ['is', 0]]) {
        assert.equal(firstDayOfWeek(locale), day, locale);
      }
    } finally {
      if (saved) Object.defineProperty(proto, 'getWeekInfo', saved);
      if (savedProp) Object.defineProperty(proto, 'weekInfo', savedProp);
    }
  });
});
