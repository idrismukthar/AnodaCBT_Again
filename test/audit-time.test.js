const test = require("node:test");
const assert = require("node:assert/strict");
const { formatNigeriaTimestamp, parseUtcTimestamp } = require("../lib/audit-time");

test("UTC audit timestamps display in Nigeria time regardless of host timezone", () => {
  assert.equal(
    formatNigeriaTimestamp("2026-12-22T02:23:50.000Z"),
    "Tue, 22 Dec 2026, 03:23:50.000 WAT"
  );
  assert.equal(
    formatNigeriaTimestamp("2026-12-22 02:23:50"),
    "Tue, 22 Dec 2026, 03:23:50.000 WAT"
  );
});

test("invalid audit timestamps remain visible instead of becoming a success-shaped date", () => {
  assert.equal(parseUtcTimestamp("not-a-date"), null);
  assert.equal(formatNigeriaTimestamp("not-a-date"), "not-a-date");
});
