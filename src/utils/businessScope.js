// Business scope for tenant tables that carry a business_id column.
// Super Admin is tenant-wide when no business is selected. A selected business
// scopes the same endpoints as a business admin without changing the user's role.
export function businessScope(req, alias = "") {
  if (req.user?.businessId == null) {
    return { sql: "1 = 1", params: [] };
  }
  return { sql: `${alias ? `${alias}.` : ""}business_id = ?`, params: [Number(req.user.businessId)] };
}

export function businessScopedWhere(req, id, alias = "") {
  const where = id === undefined ? {} : { id };
  if (req.user?.businessId != null) {
    where.business_id = Number(req.user.businessId);
  }
  return where;
}
