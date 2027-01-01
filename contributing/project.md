# Wharfie Application Structure

An application owns its CLI and declares the work that Wharfie can run.
Choose the layout that matches your build:

- **[TypeScript or JavaScript](../docs/guides/application-structure.md):**
  start with `defineApp({ id, main })` in `wharfie.app.js`. When you omit
  `targets`, the Node builder packages for the current machine.
- **[Rust with Cargo](../docs/guides/rust-applications.md#write-the-program):**
  register handlers with `wharfie-app` and embed the JSON manifest with
  `wharfie-resident`. The program is its own entrypoint.
- **[Compiled or mixed applications](../docs/guides/native-applications.md):**
  describe the target and entrypoints in `wharfie.app.json`. Package the
  compiled executable with the Node builder on the target platform.

See the [operator guides](../docs/README.md#find-the-right-guide) for
host-specific commands and storage.
