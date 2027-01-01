# Contracts

[Route Node changes](node-review.md) before editing shared acceptance.
Portable declarations and independently reviewed answers live in
[conformance/v1](../../conformance/v1/README.md). Keep spelling-sensitive and
malformed inputs in `.raw`; generate large cases from bounded recipes.

Start with `src/contracts/` for canonical values, typed IDs, manifest checks
and activity frames. `assets/` describes build inputs. These modules must
not open files, dispatch work or import other product domains.

Pair `app-manifest.js` with `test/contracts/app-manifest-v4-schedules.test.js`;
pair `activity-protocol.js` with `test/contracts/activity-protocol.test.js`
and the Rust protocol fixtures. Test malformed values, unknown fields,
ordering and stable digests. `test/contracts/identity-spine.test.js` connects
identities across boundaries. Check `test/app-api.test.js` for public
shorthand. Document protocol changes in `docs/guides/native-activity-protocol.md`.
