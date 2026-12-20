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

// Regions whose week starts on Sunday, Saturday or Friday, from CLDR 48's weekData (firstDay); every
// other region starts it on Monday. Used where the browser does not report week data itself
// (Intl.Locale's getWeekInfo/weekInfo, missing from Firefox).
const SUNDAY_FIRST = new Set(('AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN IS JM JP KE '
  + 'KH KR LA MH MM MO MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW').split(' '));
const SATURDAY_FIRST = new Set('AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY'.split(' '));
const FRIDAY_FIRST = new Set(['MV']);

// The first day of the week where the reader is, as Date#getDay counts (0 = Sunday), read from the
// browser's locale: its region when it names one ("fr-FR", "en-GB"), else the region the language
// most likely means ("en" is en-US, "fr" is France).
export function firstDayOfWeek(locale) {
  let loc;
  try { loc = new Intl.Locale(locale || 'en'); } catch { return 1; }
  const info = typeof loc.getWeekInfo === 'function' ? loc.getWeekInfo() : loc.weekInfo;
  if (info && Number.isInteger(info.firstDay)) return info.firstDay % 7;
  let region = loc.region;
  if (!region) { try { region = loc.maximize().region; } catch { region = undefined; } }
  if (SUNDAY_FIRST.has(region)) return 0;
  if (SATURDAY_FIRST.has(region)) return 6;
  if (FRIDAY_FIRST.has(region)) return 5;
  return 1;
}

// "Next week" (#924): 9:00 on the first day of the coming week, as other mail apps read it, not
// the same weekday seven days on. On that first day itself it is a week later.
export function nextWeekStart(now = new Date(), firstDay = 1) {
  const ahead = ((firstDay - now.getDay() + 7) % 7) || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, 9, 0, 0, 0);
}

// The browser's own locale, which carries the region ("en-GB") that a UI language alone ("en")
// does not.
export const browserLocale = () => (typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language)) || 'en';
