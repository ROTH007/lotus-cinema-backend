# Phase 3C: checks that are still open

Everything else about voids was verified automatically (backend tests, a real Postgres engine, a real Postgres connection pool,
browser runs, and the deployed TEST site as a cashier). These two need a person or a real device.

## 1. Approval expiry at the exact boundary (needs a manager or Superadmin)

An approval lasts until the end of the Phnom Penh shop day: **00:00 in Phnom Penh = 17:00 UTC**. The pool test could only check
requests that were already past that moment (5 of 5 expired) and the database rule that refuses a refund after the window.
The "paid one second before midnight" side has not been seen on the deployed site.

How to check on TEST (about 5 minutes around midnight, Phnom Penh time):

1. As the Aeon test cashier, make sure a void request is waiting (Voids tab shows "Waiting for a manager").
2. As the Aeon manager (or Superadmin), approve it between 23:50 and 23:58. The card shows "N m left".
3. A. Before 00:00: as the cashier, Voids → "Confirm cash refund of $X" → confirm. Expect: the void slip, request "Refunded".
   B. Repeat with a second request approved at 23:55, and confirm after 00:00. Expect: "The approval ran out at the end of the
   shop day. Ask again." (409 APPROVAL_EXPIRED), the request shows "Approval expired", the sale is still Paid, and the cashier can
   ask again.
4. Reassigning an approval after 00:00 must also be refused ("Only an approved refund, not yet confirmed, can be reassigned").
5. Look at the audit log: one `POS_VOID_EXPIRED` row from the SYSTEM actor per expired request.

Pass: no refund is ever recorded with a time after 00:00 on the approval day, and the report counts the refund on the day the
cash was handed back.

## 2. Physical printer (needs the shop's printer)

Since Phase 3D the receipt and the void slip share one layout (`PosPaper.jsx`): black and white, 72 mm wide, Lotus Cinema logo in black.
The print stylesheet uses a named page (`size: auto`, 4 mm margin) so the paper size comes from the printer you choose in the print dialog
(the site-wide "A4, 14 mm margin" rule and the old `80mm auto` value no longer decide it). Checked so far in Chromium-based browsers
(print preview and PDF output): only the sheet prints, one page, nothing hidden, thank-you footer present. Not yet seen on paper, or in Firefox or Safari:

- Printer model and browser used at the counter: ______
- In the print dialog choose the 80 mm roll paper, scale 100% ("fit to page" off), margins "default" or "none": the sheet is 72 mm wide, edges are not clipped, no blank page follows.
- Khmer text prints legibly (names, the slip title, reasons) and the black logo keeps its thin lines.
- The cut falls below the end of the sheet (a slip ends with two signature lines; the customer's is optional).
- A long reason (500 characters) with a 6-line sale: it fits on the roll; on a short fixed page it may continue on a second page (never a blank one).
- Print the receipt of the same sale afterwards: it must not print the slip, and vice versa.
