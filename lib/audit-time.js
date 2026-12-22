const nigeriaTimeFormatter = new Intl.DateTimeFormat("en-NG", {
  timeZone: "Africa/Lagos",
  year: "numeric",
  weekday: "short",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});

function parseUtcTimestamp(value) {
  const timestamp = String(value || "");
  const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(timestamp)
    ? `${timestamp.replace(" ", "T")}Z`
    : timestamp;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatNigeriaTimestamp(value) {
  const date = parseUtcTimestamp(value);
  return date ? `${nigeriaTimeFormatter.format(date)} WAT` : String(value || "—");
}

module.exports = { formatNigeriaTimestamp, parseUtcTimestamp };
