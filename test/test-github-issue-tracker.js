'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GithubIssueTrackerError,
  createGithubIssueTracker,
  validateIdentity
} = require('../lib/github-issue-tracker');
const { canonicalReport, markerForReport } = require('../lib/issue-reporting');

const IDENTITY = {
  host: 'github.com',
  owner: 'bold-leaps',
  repository: 'easy-mcp',
  repository_id: 'R_kgDOWBUbhg'
};

function fixture(outputs) {
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const next = outputs.shift();
    if (next instanceof Error) {
      callback(next, '', next.message);
      return;
    }
    callback(null, typeof next === 'string' ? next : JSON.stringify(next), '');
  };
  return { calls, execFile };
}

function repositoryPayload(overrides = {}) {
  return {
    data: {
      repository: {
        id: 'R_kgDOWBUbhg',
        nameWithOwner: 'bold-leaps/easy-mcp',
        hasIssuesEnabled: true,
        viewerPermission: 'READ',
        issueTypes: {
          nodes: [{ id: 'IT_bug', name: 'Bug' }, { id: 'IT_feature', name: 'Feature' }],
          pageInfo: { hasNextPage: false }
        },
        ...overrides
      }
    }
  };
}

function page(nodes, hasNextPage = false, endCursor = null) {
  return {
    data: {
      repository: {
        id: 'R_kgDOWBUbhg',
        nameWithOwner: 'bold-leaps/easy-mcp',
        issues: { nodes, pageInfo: { hasNextPage, endCursor } }
      }
    }
  };
}

test('identity validation rejects option-shaped, redirected, and malformed identities', () => {
  assert.deepEqual(validateIdentity(IDENTITY), IDENTITY);
  assert.throws(() => validateIdentity({ ...IDENTITY, owner: '--owner' }), { code: 'INVALID_TRACKER_IDENTITY' });
  assert.throws(() => validateIdentity({ ...IDENTITY, host: 'github.com/other' }), { code: 'INVALID_TRACKER_IDENTITY' });
  assert.throws(() => validateIdentity({ ...IDENTITY, repository_id: 'repo-1' }), { code: 'INVALID_TRACKER_IDENTITY' });
});

test('probe uses fixed read-only gh commands and verifies repository identity and native types', async () => {
  const fake = fixture(['gh version 2.45.0\n', repositoryPayload()]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile });
  const result = await tracker.probe();
  assert.equal(result.cli_version, '2.45.0');
  assert.equal(result.identity_verified, true);
  assert.deepEqual(result.native_types.map(type => type.name), ['Bug', 'Feature']);
  assert.equal(result.write_capability, 'read_only_adapter');
  assert.deepEqual(fake.calls.map(call => call.args[0]), ['version', 'api']);
  assert.ok(fake.calls[1].args.includes('graphql'));
  assert.equal(fake.calls[1].options.shell, false);
  assert.equal(fake.calls[1].args.some(arg => /create|edit|delete|comment|reopen/i.test(arg)), false);
});

test('probe refuses a repository redirect, disabled issues, and missing native types', async () => {
  const redirected = fixture(['gh version 2.45.0\n', repositoryPayload({ nameWithOwner: 'other/easy-mcp' })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: redirected.execFile }).probe(), { code: 'TRACKER_IDENTITY_MISMATCH' });

  const disabled = fixture(['gh version 2.45.0\n', repositoryPayload({ hasIssuesEnabled: false })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: disabled.execFile }).probe(), { code: 'ISSUES_DISABLED' });

  const noTypes = fixture(['gh version 2.45.0\n', repositoryPayload({ issueTypes: { nodes: [], pageInfo: { hasNextPage: false } } })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: noTypes.execFile }).probe(), { code: 'NATIVE_ISSUE_TYPE_UNAVAILABLE' });

  const override = fixture([]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: override.execFile }).probe({ ...IDENTITY, owner: 'other' }), { code: 'TRACKER_IDENTITY_OVERRIDE' });
});

test('enumerates open and closed issues across pages and excludes pull requests', async () => {
  const report = { kind: 'bug', tool_name: 'send_agent_message', problem_key: 'composer-wrap-unverified' };
  const canonical = canonicalReport(report);
  const fake = fixture([
    page([{
      number: 10, url: 'https://github.com/bold-leaps/easy-mcp/issues/10',
      title: 'Exact', body: markerForReport(report), state: 'OPEN', stateReason: 'COMPLETED', locked: true,
      repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp' },
      issueType: { id: 'IT_bug', name: 'Bug' },
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
      comments: { nodes: [], pageInfo: { hasNextPage: false } }
    }, {
      number: 11, url: 'https://github.com/bold-leaps/easy-mcp/pull/11',
      title: 'PR', body: '', state: 'OPEN', issueType: { id: 'IT_bug', name: 'Bug' },
      repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp' },
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
      comments: { nodes: [], pageInfo: { hasNextPage: false } }
    }], true, 'cursor-1'),
    page([{
      number: 12, url: 'https://github.com/bold-leaps/easy-mcp/issues/12',
      title: 'composer-wrap-unverified', body: 'terminal.send_agent_message', state: 'CLOSED',
      repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp' },
      issueType: { id: 'IT_bug', name: 'Bug' },
      labels: { nodes: [], pageInfo: { hasNextPage: false } },
      comments: { nodes: [], pageInfo: { hasNextPage: false } }
    }, {
      number: 13, url: 'https://github.com/bold-leaps/easy-mcp/issues/13',
      title: 'Fingerprint collision', body: 'No canonical marker here.', state: 'OPEN',
      repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp' },
      issueType: { id: 'IT_bug', name: 'Bug' },
      labels: { nodes: [{ name: canonical.labels[3] }], pageInfo: { hasNextPage: false } },
      comments: { nodes: [], pageInfo: { hasNextPage: false } }
    }])
  ]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile });
  const result = await tracker.enumerateCandidates({ identity: IDENTITY, report });
  assert.equal(result.candidates.length, 3);
  assert.equal(result.candidates[0].fingerprint, canonical.fingerprint);
  assert.equal(result.candidates[0].state_reason, 'COMPLETED');
  assert.equal(result.candidates[0].locked, true);
  assert.equal(Object.prototype.hasOwnProperty.call(result.candidates[0], 'body'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result.candidates[0], 'comments'), false);
  assert.equal(result.candidates[1].legacy_equivalent, false);
  assert.equal(result.candidates[1].legacy_candidate, true);
  assert.equal(result.candidates[2].identity_status, 'label_collision');
  assert.equal(result.excluded_pull_requests, 0);
  assert.deepEqual(result.search_complete, {
    all_states: true, pagination_complete: true,
    repository_verified: true, legacy_search_complete: true
  });
  const issueCall = fake.calls[0];
  assert.ok(issueCall.args.some(arg => arg.includes('states:[OPEN,CLOSED]')));
  assert.equal(issueCall.args.some(arg => arg.includes('pullRequest')), false);
  assert.equal(issueCall.options.shell, false);
});

test('pagination cap is incomplete and cannot claim exhaustive legacy search', async () => {
  const fake = fixture([page([], true, 'cursor-1')]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile, limits: { max_pages: 1 } });
  const result = await tracker.enumerateIssues({ identity: IDENTITY });
  assert.equal(result.complete, false);
  assert.equal(result.reason, 'PAGE_CAP');
  assert.equal(result.pages, 1);
});

test('refuses unverified issue nodes and incomplete nested pagination', async () => {
  const missingRepository = fixture([page([{
    number: 20, url: 'https://github.com/bold-leaps/easy-mcp/issues/20',
    title: 'Missing proof', body: '', state: 'OPEN',
    issueType: { id: 'IT_bug', name: 'Bug' },
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
    comments: { nodes: [], pageInfo: { hasNextPage: false } }
  }])]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: missingRepository.execFile }).enumerateIssues({ identity: IDENTITY }), { code: 'TRACKER_IDENTITY_MISMATCH' });

  const nestedIncomplete = fixture([page([{
    number: 21, url: 'https://github.com/bold-leaps/easy-mcp/issues/21',
    title: 'Nested', body: '', state: 'OPEN',
    repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp' },
    issueType: { id: 'IT_bug', name: 'Bug' },
    labels: { nodes: [], pageInfo: { hasNextPage: true } },
    comments: { nodes: [], pageInfo: { hasNextPage: false } }
  }])]);
  const nested = await createGithubIssueTracker({ identity: IDENTITY, exec_file: nestedIncomplete.execFile }).enumerateIssues({ identity: IDENTITY });
  assert.equal(nested.complete, false);
  assert.equal(nested.reason, 'NESTED_PAGINATION_INCOMPLETE');
});

test('refuses repeated or malformed page cursors and malformed JSON safely', async () => {
  const repeated = fixture([page([], true, 'same'), page([], true, 'same')]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: repeated.execFile }).enumerateIssues({ identity: IDENTITY }), { code: 'MALFORMED_GH_RESPONSE' });
  const malformedPage = fixture([{ data: { repository: { id: 'R_kgDOWBUbhg', nameWithOwner: 'bold-leaps/easy-mcp', issues: { nodes: [], pageInfo: {} } } } }]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: malformedPage.execFile }).enumerateIssues({ identity: IDENTITY }), { code: 'MALFORMED_GH_RESPONSE' });
  const malformedJson = fixture(['gh version 2.45.0\n', 'not-json']);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: malformedJson.execFile }).probe(), { code: 'MALFORMED_GH_RESPONSE' });
});

test('adapter maps bounded gh failures without exposing raw output', async () => {
  const forbidden = Object.assign(new Error('token=secret'), { status: 403 });
  const fake = fixture([forbidden]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile }).version(), error => {
    assert.ok(error instanceof GithubIssueTrackerError);
    assert.equal(error.code, 'GH_FORBIDDEN');
    assert.ok(!error.message.includes('secret'));
    return true;
  });
  const timeout = Object.assign(new Error('timed out'), { killed: true, code: 'ETIMEDOUT' });
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: fixture([timeout]).execFile }).version(), { code: 'GH_TIMEOUT' });
});
