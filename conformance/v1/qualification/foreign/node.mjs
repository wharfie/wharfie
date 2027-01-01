// One process per open. Only used inside the disposable producer workspace.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { createLocalAppStorageLayout } from '../../../../src/host/local-app-storage.js';
import { createControlDBClient } from '../../../../src/storage/db.js';

const [operation, token] = process.argv.slice(2);
assert.ok(operation === 'seed' || operation === 'read');
assert.match(token, /^[a-f0-9]{32}$/u);
const dataRoot = join(process.cwd(), 'store');
assert.equal(process.env.WHARFIE_DATA_ROOT, dataRoot);
const { controlPath } = createLocalAppStorageLayout({
  appId: 'steady-file',
  dataRoot,
});
const readOnly = operation === 'read';
if (!readOnly) assert.deepEqual(readdirSync(dataRoot), []);
const db = await createControlDBClient('lmdb', { path: controlPath, readOnly });
const table = { tableName: 'records', keyName: 'pk' };
const record = { pk: 'foreign-root', token };
try {
  if (!readOnly) await db.put({ ...table, record });
  assert.deepEqual(await db.get({ ...table, keyValue: record.pk }), record);
} finally {
  await db.close();
}
process.stdout.write(`${operation}:closed\n`);
