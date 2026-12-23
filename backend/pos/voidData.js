// Reading void requests and reversals: the shapes the sale detail, the void screens and the void slip all share.
const { branchesByCinema } = require('../utils/showtimeBranch');

const NAME = (a) => `COALESCE(NULLIF(${a}.full_name, ''), ${a}.username)`;
const idOrNull = (v) => (v == null ? null : Number(v));

// What a void request looks like to the till and to the approvers (columns come from REQUEST_SQL).
const requestView = (r) => ({
  id: Number(r.request_id),
  saleId: Number(r.sale_id),
  receiptNo: r.receipt_no,
  cinemaId: Number(r.cinema_id),
  totalCents: Number(r.total_cents),
  status: r.status,
  reason: r.reason,
  requestedBy: { id: Number(r.requested_by), name: r.requester_name },
  createdAt: r.created_at,
  decidedBy: r.decided_by == null ? null : { id: Number(r.decided_by), name: r.decider_name },
  decidedAt: r.decided_at || null,
  decisionNote: r.decision_note || null,
  approvalExpiresAt: r.approval_expires_at || null,
  closedBy: r.closed_by == null ? null : { id: Number(r.closed_by), name: r.closer_name },
  closedAt: r.closed_at || null,
  closedNote: r.closed_note || null,
  completedAt: r.completed_at || null,
  // recovery: who must hand the cash back now (the requester unless the refund was reassigned), and whether they still can
  assignedTo: r.assigned_to == null ? null : { id: Number(r.assigned_to), name: r.assignee_name },
  assignedBy: r.assigned_by == null ? null : { id: Number(r.assigned_by), name: r.assigner_name },
  assignedAt: r.assigned_at || null,
  assignedNote: r.assigned_note || null,
  refunder: { id: Number(r.assigned_to == null ? r.requested_by : r.assigned_to), name: r.assigned_to == null ? r.requester_name : r.assignee_name },
  requesterActive: Number(r.requester_active) > 0, // still a POS_STAFF member of this cinema (false only when moved or demoted: the request is stranded)
  requesterStatus: r.requester_status, // ACTIVE | SUSPENDED | DEACTIVATED: a suspended or deactivated cashier cannot act, so approvers reject, revoke or reassign
  refunderActive: Number(r.refunder_active) > 0, // a member AND an ACTIVE account: the only person who can hand the cash back now
  refunderStatus: r.refunder_status,
  voidId: idOrNull(r.void_id),
  voidReceiptNo: r.void_receipt_no || null,
});

const REQUEST_SQL = `SELECT r.request_id, r.sale_id, r.cinema_id, r.requested_by, r.reason, r.status, r.created_at, r.decided_by, r.decided_at,
  r.decision_note, r.approval_expires_at, r.closed_by, r.closed_at, r.closed_note, r.completed_at,
  r.assigned_to, r.assigned_by, r.assigned_at, r.assigned_note,
  s.receipt_no, s.total_cents, ${NAME('ru')} AS requester_name, ${NAME('du')} AS decider_name, ${NAME('cu')} AS closer_name,
  ${NAME('au')} AS assignee_name, ${NAME('bu')} AS assigner_name,
  CASE WHEN ru.role = 'POS_STAFF' AND ru.cinema_id = r.cinema_id THEN 1 ELSE 0 END AS requester_active,
  CASE WHEN COALESCE(au.role, ru.role) = 'POS_STAFF' AND COALESCE(au.cinema_id, ru.cinema_id) = r.cinema_id AND COALESCE(au.status, ru.status) = 'ACTIVE' THEN 1 ELSE 0 END AS refunder_active,
  ru.status AS requester_status, COALESCE(au.status, ru.status) AS refunder_status,
  v.void_id, v.void_receipt_no
  FROM pos_void_requests r
  JOIN pos_sales s ON s.sale_id = r.sale_id
  JOIN users ru ON ru.user_id = r.requested_by
  LEFT JOIN users du ON du.user_id = r.decided_by
  LEFT JOIN users cu ON cu.user_id = r.closed_by
  LEFT JOIN users au ON au.user_id = r.assigned_to
  LEFT JOIN users bu ON bu.user_id = r.assigned_by
  LEFT JOIN pos_voids v ON v.request_id = r.request_id`;

const latestRequest = async (db, saleId) => {
  const r = await db.prepare(`${REQUEST_SQL} WHERE r.sale_id = ? ORDER BY r.request_id DESC LIMIT 1`).get(saleId);
  return r ? requestView(r) : null;
};

const VOID_SQL = `SELECT v.void_id, v.void_receipt_no, v.sale_id, v.request_id, v.cinema_id, v.refund_cents, v.currency, v.reason,
  v.requested_by, v.requested_at, v.approved_by, v.approved_at, v.refunded_by, v.refunded_at, v.void_day,
  s.receipt_no AS sale_receipt_no, s.created_at AS sale_at, s.total_cents, s.cashier_id,
  q.assigned_to, q.assigned_at, q.assigned_note, ${NAME('bu')} AS assigner_name,
  ${NAME('cu')} AS cashier_name, ${NAME('ru')} AS requester_name, ${NAME('au')} AS approver_name, ${NAME('fu')} AS refunder_name
  FROM pos_voids v
  JOIN pos_void_requests q ON q.request_id = v.request_id
  LEFT JOIN users bu ON bu.user_id = q.assigned_by
  JOIN pos_sales s ON s.sale_id = v.sale_id
  JOIN users cu ON cu.user_id = s.cashier_id
  JOIN users ru ON ru.user_id = v.requested_by
  JOIN users au ON au.user_id = v.approved_by
  JOIN users fu ON fu.user_id = v.refunded_by`;

// The void slip: everything printed on it, and the short form the sale detail carries.
async function voidSlip(db, v) {
  const lines = await db
    .prepare('SELECT item_id, name_snapshot, name_km_snapshot, size_snapshot, unit_cents, quantity, line_cents FROM pos_sale_items WHERE sale_id = ? ORDER BY line_id')
    .all(v.sale_id);
  const branch = (await branchesByCinema(db)).get(Number(v.cinema_id));
  return {
    voidId: Number(v.void_id),
    voidReceiptNo: v.void_receipt_no,
    saleId: Number(v.sale_id),
    saleReceiptNo: v.sale_receipt_no,
    saleAt: v.sale_at,
    cinemaId: Number(v.cinema_id),
    branchName: branch ? branch.name : null,
    currency: v.currency,
    refundCents: Number(v.refund_cents),
    reason: v.reason,
    cashier: v.cashier_name,
    requestedBy: { id: Number(v.requested_by), name: v.requester_name },
    requestedAt: v.requested_at,
    approvedBy: { id: Number(v.approved_by), name: v.approver_name },
    approvedAt: v.approved_at,
    refundedBy: { id: Number(v.refunded_by), name: v.refunder_name },
    refundedAt: v.refunded_at,
    // set only when the refund was handed to someone other than the requester
    reassigned: v.assigned_to == null ? null : { by: v.assigner_name, at: v.assigned_at, note: v.assigned_note },
    voidDay: v.void_day,
    items: lines.map((l) => ({
      itemId: Number(l.item_id),
      name: l.name_snapshot,
      nameKm: l.name_km_snapshot || null,
      size: l.size_snapshot || null,
      unitCents: Number(l.unit_cents),
      quantity: Number(l.quantity),
      lineCents: Number(l.line_cents),
    })),
  };
}

const voidOfSale = async (db, saleId) => {
  const v = await db.prepare(`${VOID_SQL} WHERE v.sale_id = ?`).get(saleId);
  return v ? voidSlip(db, v) : null;
};

module.exports = { NAME, REQUEST_SQL, requestView, latestRequest, VOID_SQL, voidSlip, voidOfSale };
