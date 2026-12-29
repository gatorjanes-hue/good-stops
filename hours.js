// Small reader for the common shapes of OpenStreetMap opening_hours.
// isOpenAt(text, date) returns true, false, or null when the text is missing
// or uses syntax this reader does not handle (months, holidays, sunrise...).
(function (root) {
  const DAYS = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };

  function parseDays(spec) {
    const set = new Set();
    for (const part of spec.split(',')) {
      const m = part.trim().toLowerCase().match(/^([a-z]{2})(?:\s*-\s*([a-z]{2}))?$/);
      if (!m || !(m[1] in DAYS) || (m[2] && !(m[2] in DAYS))) return null;
      let d = DAYS[m[1]];
      const end = m[2] ? DAYS[m[2]] : d;
      for (let i = 0; i < 7; i++) {
        set.add(d);
        if (d === end) break;
        d = (d + 1) % 7;
      }
    }
    return set;
  }

  function parseTimes(spec) {
    const out = [];
    for (const part of spec.split(',')) {
      const m = part.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
      if (!m) return null;
      const a = +m[1] * 60 + +m[2];
      let b = +m[3] * 60 + +m[4];
      if (b <= a) b += 1440; // runs past midnight
      out.push([a, b]);
    }
    return out;
  }

  function parse(text) {
    if (!text) return null;
    const t = text.trim();
    if (/^24\/7$/.test(t)) return { always: true };
    const week = Array.from({ length: 7 }, () => null); // null = not stated
    for (const raw of t.split(';')) {
      const rule = raw.trim();
      if (!rule) continue;
      const m = rule.match(/^((?:[A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?)(?:\s*,\s*[A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?)*)?\s*(.*)$/);
      if (!m) return null;
      let dayPart = m[1];
      let rest = m[2].trim();
      if (dayPart && /^ph$/i.test(dayPart.trim())) continue; // holidays: ignore the rule
      const days = dayPart ? parseDays(dayPart) : new Set([0, 1, 2, 3, 4, 5, 6]);
      if (!days) return null;
      let ranges;
      if (/^(off|closed)$/i.test(rest)) ranges = [];
      else if (/^24\/7$/.test(rest) || (rest === '' && dayPart)) ranges = [[0, 1440]];
      else ranges = parseTimes(rest);
      if (!ranges) return null;
      for (const d of days) week[d] = ranges;
    }
    // OpenStreetMap convention: a day no rule mentions is closed.
    return { week: week.map((r) => r || []) };
  }

  function isOpenAt(text, date) {
    const p = parse(text);
    if (!p) return null;
    if (p.always) return true;
    const day = date.getDay();
    const min = date.getHours() * 60 + date.getMinutes();
    const today = p.week[day];
    const yesterday = p.week[(day + 6) % 7];
    if (today.some(([a, b]) => min >= a && min < b)) return true;
    if (yesterday && yesterday.some(([a, b]) => b > 1440 && min < b - 1440)) return true;
    return false;
  }

  root.Hours = { isOpenAt, parse };
})(typeof window !== 'undefined' ? window : globalThis);
