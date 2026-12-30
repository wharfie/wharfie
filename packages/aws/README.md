# `@wharfie/aws`

This is Wharfie's version-matched AWS deployment companion. Wharfie's preview
workflow quarantines the core package on npm, requires registry proof and
reviewed promotion to the `preview` channel, and attaches this companion
tarball to the matching GitHub prerelease. For the published v0.0.20 pair,
see the [installation guide](https://github.com/wharfie/wharfie/blob/master/docs/guides/installation.md#aws-deployment-companion).

To test the **0.0.21 candidate**, verify both tarballs against the same
candidate manifest and checksums, then install them in a clean builder:

```bash
npm install --save-dev /absolute/path/to/wharfie-wharfie-0.0.21.tgz \
  /absolute/path/to/wharfie-aws-0.0.21.tgz --save-exact
```

For a future release that publishes both packages to npm, check the release
manifest for `npm-preview` on both tarballs. Install both at the same exact
version. The v0.0.20 companion is a GitHub download only.

Wharfie validates the package identity and its exact SDK binding contract
before use. Only the outer operator produced by `app package
--self-deployable` may embed this companion when it is present and compatible.
Ordinary application SEAs and the nested Linux payload remain AWS-provider-free.
The generated entry, bundle, SEA blob, and executable evidence bind the graph
actually bundled for that artifact. This package is not a generic provider or
plugin API.
