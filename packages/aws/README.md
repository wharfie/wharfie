# `@wharfie/aws`

This is Wharfie's version-matched AWS deployment companion. Wharfie's preview
workflow quarantines the core package on npm, requires registry proof and
reviewed promotion to the `preview` channel, and attaches this companion
tarball to the matching [GitHub prerelease](https://github.com/wharfie/wharfie/releases/tag/v0.0.19).
After verifying the release checksums, install both into the same clean builder:

```bash
npm install --save-dev @wharfie/wharfie@0.0.19 \
  /absolute/path/to/wharfie-aws-0.0.19.tgz --save-exact
```

For a future release that publishes both packages to npm, check the release
manifest for `npm-preview` on both tarballs. Install both at the same exact
version. v0.0.19 still requires the tarball above.

Wharfie validates the package identity and its exact SDK binding contract
before use. Only the outer operator produced by `app package
--self-deployable` may embed this companion when it is present and compatible.
Ordinary application SEAs and the nested Linux payload remain AWS-provider-free.
The generated entry, bundle, SEA blob, and executable evidence bind the graph
actually bundled for that artifact. This package is not a generic provider or
plugin API, and the preview workflow does not publish it to npm.
