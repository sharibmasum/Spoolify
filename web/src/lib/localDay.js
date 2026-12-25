// Turns days picked in <input type="date"> into the times those days start and end in
// the browser's time zone, for the history filter (SPOOL-62). The API reads a plain
// date as a UTC day, but the page shows local times.

const time = (date) => (Number.isNaN(date.getTime()) ? null : date.toISOString());

// day: "YYYY-MM-DD" or "". A day that can't be converted is sent as it is, so the API
// says what is wrong with it. to is the day's last millisecond, as the API includes it.
export function localDayRange(from, to) {
  // A date-time with no zone is read as local time.
  const start = new Date(`${from}T00:00`);
  const end = new Date(`${to}T00:00`);
  end.setDate(end.getDate() + 1);
  end.setMilliseconds(-1);
  return { from: from && (time(start) ?? from), to: to && (time(end) ?? to) };
}
