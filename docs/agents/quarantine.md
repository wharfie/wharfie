# Historical evidence

`quarantine/aws-controller/src/` preserves controller code needed for
replacement evidence under ADR 0035. Its tests live in
`test/quarantine/aws-controller/`. `quarantine/unreferenced/src/` holds
separate private helpers. Both trees participate in lint, strict checking
and coverage. Neither ships or supplies code to a product domain.

For current AWS work start in `src/deployment/providers/aws/`. Do not route
a new feature through the retained controller. For boundary changes run
`test/quarantine/aws-controller/managed-namespaces.test.js`, the active
deployment namespace suite, package verification and the layout checker.
