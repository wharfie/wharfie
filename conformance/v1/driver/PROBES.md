# Private probe controls

Run [test_probes.py](test_probes.py) with the ordinary witness from the
[Linux driver job](README.md#reproduce-on-github-actions):

```sh
python3 -B conformance/v1/driver/test_probes.py "$RUNNER_TEMP/handler"
```

These judge regressions add no qualification cells. Both generators must
return an empty sequence in release mode.

* Replacement and restoration preserve 0400 on the descriptor and 0500
  on the handler. A malformed-input trial must reach the declared parser.
* `identity_checks` sends framed documents at depths 127, 128 and 129,
  then all 11 [identity trials](../README.md#identity-trial-anchors).
  The peer derives 13 rows per supplied descriptor. A wrong final preimage
  with the correct digest and ID must fail first at `identity-vector`.
  The three retained-link trials also exercise cold copies of the real
  staged run and require both reader and confirmed output refusal.
* `corruption_checks` runs six [consent](../interfaces.md#root-01-and-consent-01)
  and six [observation](../observations.md#start-and-terminal-bindings)
  mutations on separate completed copies at head 8. The peer exports
  the extra work row and orphan attempt for the judge to reject, and
  refuses the duplicate singleton receipt. Missing and changed starts
  each require another fresh store killed at head 3 before release.
  Check ten physical fields on completed copies and eight before release,
  where the timer and settlement terminal are absent.

The synthetic peer writes its private capture start just after committing
STARTED. A reader racing that write allows up to 500 ms for the file to
appear. The offline probes read the stored members directly. This fixture
cannot establish an engine's atomic start retention. Keep all private
records, including the unmasked start, inside the temporary trial root.
