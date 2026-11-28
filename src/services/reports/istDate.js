// services/reports/istDate.js
//
// THE single source of calendar boundaries for every report: Dashboard,
// Profit & Loss (and its trend/drill-downs), Business Analytics, and the
// In/Out register. Business days are India Standard Time (Asia/Kolkata,
// UTC+05:30, no daylight saving) - never the server's own timezone, so a
// server running in UTC and one running in IST produce identical figures.
//
// A "key" is an IST calendar label:
//   day   "YYYY-MM-DD"
//   week  "YYYY-MM-DD" of the Sunday that starts the IST week
//   month "YYYY-MM"
//   hour  "YYYY-MM-DDTHH:00"
// Every range is a real instant pair: [start, end] inclusive (end = last
// millisecond), or [start, endExclusive) where named so.

export const IST_OFFSET_MS = 330 * 60 * 1000;
// For MongoDB date operators ($dateToString, $hour, $month, ...).
export const MONGO_TIMEZONE = "+05:30";

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n) => String(n).padStart(2, "0");

// A Date whose UTC fields read as the IST wall-clock of `d`.
const shifted = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS);
// The real instant at IST midnight of y/m(0-based)/d.
const istMidnight = (y, m, d) => new Date(Date.UTC(y, m, d) - IST_OFFSET_MS);

// Accepts a Date/timestamp, or an already-IST "YYYY-MM-DD" key (returned as is).
export const istDayKey = (d) => {
  if (typeof d === "string" && DAY_KEY_RE.test(d)) return d;
  const x = shifted(d);
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};

export const istMonthKey = (d) => istDayKey(d).slice(0, 7);

export const istWeekKey = (d) => {
  const [y, m, day] = istDayKey(d).split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, day));
  x.setUTCDate(x.getUTCDate() - x.getUTCDay()); // back to Sunday
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};

export const istHourKey = (d) => {
  const x = shifted(d);
  return `${istDayKey(d)}T${pad(x.getUTCHours())}:00`;
};

export const istKeyFor = (granularity) =>
  granularity === "hour" ? istHourKey
    : granularity === "week" ? istWeekKey
      : granularity === "month" ? istMonthKey
        : istDayKey;

// "YYYY-MM-DD" (a date filter value) -> the IST instant at the start, or
// (endOfDay) the last millisecond, of that IST calendar day. null if invalid.
export const parseIstDate = (value, endOfDay = false) => {
  if (!value || !DAY_KEY_RE.test(String(value))) return null;
  const [y, m, d] = String(value).split("-").map(Number);
  const start = istMidnight(y, m - 1, d);
  if (Number.isNaN(start.getTime())) return null;
  // Reject impossible dates such as 2026-02-31 (Date would roll them over).
  if (istDayKey(start) !== String(value)) return null;
  return endOfDay ? new Date(start.getTime() + 86400000 - 1) : start;
};

const parts = (d = new Date()) => {
  const x = shifted(d);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate(), dow: x.getUTCDay() };
};

export const startOfIstDay = (d = new Date()) => { const p = parts(d); return istMidnight(p.y, p.m, p.d); };
export const endOfIstDay = (d = new Date()) => new Date(startOfIstDay(d).getTime() + 86400000 - 1);
export const startOfIstWeek = (d = new Date()) => { const p = parts(d); return istMidnight(p.y, p.m, p.d - p.dow); };
// monthOffset: 0 = this month, -1 = previous month, ...
export const startOfIstMonth = (d = new Date(), monthOffset = 0) => { const p = parts(d); return istMidnight(p.y, p.m + monthOffset, 1); };
export const startOfIstQuarter = (d = new Date()) => { const p = parts(d); return istMidnight(p.y, Math.floor(p.m / 3) * 3, 1); };
export const startOfIstYear = (d = new Date()) => { const p = parts(d); return istMidnight(p.y, 0, 1); };
// Shift an instant by whole IST calendar days (no DST in IST, so 24h steps are exact).
export const addIstDays = (d, days) => new Date(new Date(d).getTime() + days * 86400000);

// The [start, endExclusive) instants a bucket key covers.
export const istBucketRange = (granularity, key) => {
  if (granularity === "hour") {
    const [day, hh] = String(key).split("T");
    const start = parseIstDate(day);
    if (!start) return { start: new Date(NaN), end: new Date(NaN) };
    const s = new Date(start.getTime() + Number(String(hh).slice(0, 2)) * 3600000);
    return { start: s, end: new Date(s.getTime() + 3600000) };
  }
  if (granularity === "month") {
    const [y, m] = String(key).split("-").map(Number);
    return { start: istMidnight(y, m - 1, 1), end: istMidnight(y, m, 1) };
  }
  const start = parseIstDate(key);
  if (!start) return { start: new Date(NaN), end: new Date(NaN) };
  return { start, end: addIstDays(start, granularity === "week" ? 7 : 1) };
};
