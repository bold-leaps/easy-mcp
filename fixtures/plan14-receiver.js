'use strict';

const fs = require('node:fs');
const receiptPath = process.argv[2];
if (!receiptPath) throw new Error('receipt path required');
const start = Buffer.from('\u001b[200~');
const end = Buffer.from('\u001b[201~');
let buffer = Buffer.alloc(0);
let paste = null;
let awaitingEnter = false;
let pasteCount = 0;
let enterCount = 0;

function receipt() {
  const record = { paste_count: pasteCount, enter_count: enterCount, payload: paste?.toString('utf8') || null };
  fs.writeFileSync(receiptPath, JSON.stringify(record) + '\n', { mode: 0o600 });
  process.stdout.write(`PLAN14_RECEIPT ${JSON.stringify(record)}\n`);
}

if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  for (;;) {
    if (awaitingEnter) {
      if (buffer[0] === 13 || buffer[0] === 10) {
        buffer = buffer.subarray(1);
        enterCount += 1;
        receipt();
        paste = null;
        awaitingEnter = false;
        continue;
      }
      return;
    }
    if (!paste) {
      const begin = buffer.indexOf(start);
      if (begin < 0) {
        const enter = buffer.findIndex(byte => byte === 13 || byte === 10);
        if (enter >= 0) {
          paste = buffer.subarray(0, enter);
          buffer = buffer.subarray(enter + 1);
          pasteCount += 1;
          enterCount += 1;
          receipt();
          paste = null;
          continue;
        }
        return;
      }
      buffer = buffer.subarray(begin + start.length);
      paste = Buffer.alloc(0);
    }
    const finish = buffer.indexOf(end);
    if (finish < 0) {
      paste = Buffer.concat([paste, buffer]);
      buffer = Buffer.alloc(0);
      return;
    }
    paste = Buffer.concat([paste, buffer.subarray(0, finish)]);
    buffer = buffer.subarray(finish + end.length);
    pasteCount += 1;
    awaitingEnter = true;
  }
});
process.stdout.write('PLAN14_READY\n');

