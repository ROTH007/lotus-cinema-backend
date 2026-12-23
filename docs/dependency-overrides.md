# Dependency overrides

`backend/package.json` has one `overrides` entry. Overrides replace what a package asks for, so each one is recorded here with how it was checked and how to remove it.

## `bakong-khqr` → `axios ^0.36.0`

| | |
|---|---|
| What | The National Bank of Cambodia SDK (`bakong-khqr@1.0.20`, the latest release) asks for an old `axios`. The override installs the patched 0.36 line instead. The SDK itself is unchanged (still exactly 1.0.20). |
| Why | The old line had published security advisories in a runtime dependency of the payment code. No newer SDK release exists that fixes it. |
| What we use | Only `BakongKHQR.generateIndividual` and `BakongKHQR.verify`, through [backend/khqr.js](../backend/khqr.js). They build and check the QR string locally and make no network call. The SDK functions that do use `axios` (account and transaction lookups) are not called anywhere: payment checks go through [backend/bakong.js](../backend/bakong.js). |
| Checked | KHQR strings built before and after differ only in the creation timestamp and the checksum that covers it, and both pass NBC's own validator. A KHQR booking through the API works. `backend/routes/khqr.test.js` runs in CI: valid USD and KHR strings with the booking reference inside, a damaged checksum is refused, and `axios` under the SDK resolves to 0.36 while the SDK is still 1.0.20. |
| Not checked | A real payment against Bakong (needs the live NBC account). Before the first production deploy that contains this override, make one small real KHQR payment and confirm the booking is confirmed. |
| Cost | Six small extra packages in `node_modules`. |
| Remove when | NBC publishes an SDK that depends on a patched `axios`. Delete the `overrides` block, run `npm install`, run `npm test`, and delete this section. |
| Roll back | `git revert` the commit "Pin the HTTP client inside bakong-khqr to axios 0.36". It only touches `package.json`, the lockfile and the audit baseline. |

Keep the SDK version pinned exactly (no `^`): the override is only tested against 1.0.20. The test above fails if the SDK is bumped without revisiting this file.
