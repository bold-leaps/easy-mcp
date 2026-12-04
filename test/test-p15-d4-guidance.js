'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('P15-D4 reporting guidance is truthful and privacy bounded', () => {
  const policy = read('docs/issue-reporting.md');
  const browser = read('integrations/browser/README.md');
  const tui = read('lib/tui.js');
  for (const text of [policy, browser, tui]) {
    assert.match(text, /submit_issue_report/);
    assert.match(text, /notify the supervisor/);
    assert.match(text, /raw (?:terminal\/transcript|page\/terminal)\s+output|raw transcripts/);
  }
  assert.match(policy, /actually discovers the reporting command/);
  assert.match(browser, /not\s+registered by this manual-copy milestone/);
  assert.match(browser, /manual-copy/);
  assert.match(tui, /Browser notifications and copied drafts are handoffs/);
  assert.doesNotMatch(policy, /gh issue create|gh api/);
});
