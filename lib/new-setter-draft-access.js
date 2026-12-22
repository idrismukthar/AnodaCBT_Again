function canAccessNewSetterDraft(draft, staff) {
  return staff.role === "superadmin"
    || Number(draft.owner_staff_id) === Number(staff.id);
}

function getNewSetterDraftAccessScope(staff) {
  if (staff.role === "superadmin") {
    return { clause: "1 = 1", params: [] };
  }

  return {
    clause: "d.owner_staff_id = ?",
    params: [staff.id],
  };
}

module.exports = {
  canAccessNewSetterDraft,
  getNewSetterDraftAccessScope,
};
