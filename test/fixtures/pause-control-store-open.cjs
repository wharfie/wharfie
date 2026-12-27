'use strict';

// Preload only in the first isolated `ops start`. Stop after opening the
// native environment but before the caller can create the ledger table.
const { writeSync } = require('node:fs');
const { sep } = require('node:path');
const lmdb = require('lmdb');
const open = lmdb.open;
lmdb.open = function pause(options, ...args) {
  const db = open.call(this, options, ...args);
  if (
    !options.readOnly &&
    options.path.startsWith(process.env.WHARFIE_CONTROL_PATH + sep)
  ) {
    lmdb.open = open;
    writeSync(3, 'opened');
    process.kill(process.pid, 'SIGSTOP');
  }
  return db;
};
