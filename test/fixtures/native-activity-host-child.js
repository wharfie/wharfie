// A host that a test can kill while its native activity runs.
// argv: <activity ID> <bundle file> <start frame JSON>.
import { readFileSync } from 'node:fs';

import WharfieFunction from '../../src/core/resources/builds/function.js';

const [name, bundle, start] = process.argv.slice(2);
await WharfieFunction.runPreparedActivityAttempt(
  name,
  { codeString: readFileSync(bundle, 'utf8') },
  JSON.parse(start),
);
