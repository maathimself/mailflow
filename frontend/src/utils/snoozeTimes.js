import { localDateValue, MAX_AHEAD_MS, resolveCustom } from './scheduleTimes.js';

// The custom snooze picker's values, in the browser's own time zone and wall clock, as Send
// later's are: its earliest date is today here, not the UTC date, which in the evening west of
// UTC is already tomorrow (and in the morning east of it still yesterday).
export const SNOOZE_DEFAULT_TIME = '09:00';
export const snoozeMinDate = (now = new Date()) => localDateValue(now);
// The latest date: one day inside the server's limit (SNOOZE_MAX_DAYS, a year, as for Send later),
// so any time on that date is accepted.
export const snoozeMaxDate = (now = new Date()) => localDateValue(new Date(now.getTime() + MAX_AHEAD_MS - 86_400_000));
// Whether a picked instant is past that limit: a date typed past the input's max is still accepted
// by some browsers.
export const snoozeTooFar = (until, now = new Date()) => Boolean(until) && until.getTime() > now.getTime() + MAX_AHEAD_MS;
// The date the picker opens with: tomorrow.
export const snoozeDefaultDate = (now = new Date()) =>
  localDateValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
// The picked date and time as the instant to snooze until, read as local time; null when either
// is missing or not a real date.
export const snoozeCustomUntil = (date, time) => resolveCustom(date, time);
