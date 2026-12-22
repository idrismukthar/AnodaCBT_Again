const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const {
  canAccessNewSetterDraft,
  getNewSetterDraftAccessScope,
} = require("../lib/new-setter-draft-access");

test("draft access is limited to owners and superadmins", () => {
  const draft = { id: 12, owner_staff_id: 3 };

  assert.equal(canAccessNewSetterDraft(draft, { id: 3, role: "staff" }), true);
  assert.equal(canAccessNewSetterDraft(draft, { id: 4, role: "staff" }), false);
  assert.equal(canAccessNewSetterDraft(draft, { id: 4, role: "superadmin" }), true);
});

test("draft list scope excludes collaborator rows that may have come from old self-grants", async () => {
  const database = new sqlite3.Database(":memory:");
  try {
    await new Promise((resolve, reject) => {
      database.exec(`
        CREATE TABLE new_setter_drafts (id INTEGER, owner_staff_id INTEGER, status TEXT);
        CREATE TABLE new_setter_draft_collaborators (draft_id INTEGER, staff_id INTEGER);
        INSERT INTO new_setter_drafts VALUES (1, 7, 'draft'), (2, 8, 'draft'), (3, 9, 'draft');
        INSERT INTO new_setter_draft_collaborators VALUES (2, 7);
      `, (error) => error ? reject(error) : resolve());
    });

    const scope = getNewSetterDraftAccessScope({ id: 7, role: "staff" });
    const rows = await new Promise((resolve, reject) => {
      database.all(
        `SELECT d.id FROM new_setter_drafts d
         WHERE d.status != 'archived' AND ${scope.clause}
         ORDER BY d.id`,
        scope.params,
        (error, result) => error ? reject(error) : resolve(result)
      );
    });
    assert.deepEqual(rows.map((row) => row.id), [1]);

    const superadminScope = getNewSetterDraftAccessScope({ id: 99, role: "superadmin" });
    const allRows = await new Promise((resolve, reject) => {
      database.all(
        `SELECT d.id FROM new_setter_drafts d
         WHERE d.status != 'archived' AND ${superadminScope.clause}
         ORDER BY d.id`,
        superadminScope.params,
        (error, result) => error ? reject(error) : resolve(result)
      );
    });
    assert.deepEqual(allRows.map((row) => row.id), [1, 2, 3]);
  } finally {
    await new Promise((resolve, reject) => {
      database.close((error) => error ? reject(error) : resolve());
    });
  }
});
