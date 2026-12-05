'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GithubIssueTrackerError,
  LABELS_QUERY,
  CAPABILITY_INTROSPECTION_QUERY,
  createGithubIssueTracker,
  labelsQuery,
  validateIdentity
} = require('../lib/github-issue-tracker');
const { canonicalReport, markerForReport } = require('../lib/issue-reporting');

const IDENTITY = {
  host: 'github.com',
  owner: 'bold-leaps',
  repository: 'easy-mcp',
  repository_id: 'R_kgDOWBUbhg'
};

// The verified live schema (2026-12-05) declares only `viewerCanCreateIssues`
// among the capability fields, so the fake answers the adapter's bounded,
// read-only introspection from this list and the adapter builds its selections
// from it. `capability_fields` lets a control model a hypothetical future
// schema without ever inventing a field name in a query.
function schemaFields(capabilityFields) {
  return [{ name: 'id' }, { name: 'nameWithOwner' }, { name: 'hasIssuesEnabled' },
    { name: 'viewerPermission' }, { name: 'issueTypes' }, { name: 'labels' },
    ...['viewerCanCreateIssues', 'viewerCanUpdateIssues', 'viewerCanLabelIssues']
      .filter(field => capabilityFields.includes(field)).map(name => ({ name }))];
}

function fixture(outputs, options = {}) {
  const capabilityFields = options.capability_fields ?? ['viewerCanCreateIssues'];
  const introspection = options.introspection === undefined
    ? { data: { __type: { fields: schemaFields(capabilityFields) } } }
    : options.introspection;
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    if (args.some(arg => typeof arg === 'string' && arg.includes('__type('))) {
      if (introspection instanceof Error) { callback(introspection, '', introspection.message); return; }
      callback(null, JSON.stringify(introspection), '');
      return;
    }
    const next = outputs.shift();
    if (next instanceof Error) {
      callback(next, '', next.message);
      return;
    }
    callback(null, typeof next === 'string' ? next : JSON.stringify(next), '');
  };
  return { calls, execFile };
}

// The discovery call that actually carries the requested selection, skipping the
// shared schema introspection the adapter performs first.
function graphqlCall(fake, selection) {
  return fake.calls.find(call => call.args.some(arg =>
    typeof arg === 'string' && arg.includes(selection)));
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
  assert.deepEqual(fake.calls.map(call => call.args[0]), ['version', 'api', 'api']);
  const repository = graphqlCall(fake, 'repository(owner:');
  assert.ok(repository.args.includes('graphql'));
  assert.equal(repository.options.shell, false);
  // Read-only means no mutation operation and no mutation field: a capability
  // boolean is a read, and the fixed command carries no write verb.
  assert.equal(/mutation\s*\(/.test(repository.args.join(' ')), false);
  assert.equal(/(createIssue|updateIssue|addComment|addLabelsToLabelable)\s*\(/.test(repository.args.join(' ')), false);
  // Capability truth: only the field the live schema declares is reported, the
  // rest stay undeclared (null) instead of becoming an inferred permission.
  assert.deepEqual(result.mutation_capabilities, { create_issue: null,
    update_issue: null, label_issue: null });
  assert.deepEqual(result.capability_provenance, { create_issue: 'schema_response_invalid',
    update_issue: 'undeclared_field', label_issue: 'undeclared_field' });
  assert.deepEqual(result.capability_fields, ['viewerCanCreateIssues']);
});

test('capability discovery selects only fields the schema declares and never invents one', async () => {
  // Today's verified schema: the hypothetical fields are never selected, so a
  // query cannot be rejected wholesale for an unknown field.
  const live = fixture(['gh version 2.45.0\n', repositoryPayload({ viewerCanCreateIssues: true })]);
  const liveResult = await createGithubIssueTracker({ identity: IDENTITY, exec_file: live.execFile }).probe();
  const liveQuery = graphqlCall(live, 'repository(owner:').args.join(' ');
  assert.equal(liveQuery.includes('viewerCanCreateIssues'), true);
  assert.equal(liveQuery.includes('viewerCanUpdateIssues'), false);
  assert.equal(liveQuery.includes('viewerCanLabelIssues'), false);
  assert.equal(liveQuery.includes('viewerMutationCapabilities'), false);
  assert.deepEqual(liveResult.mutation_capabilities, { create_issue: true,
    update_issue: null, label_issue: null });

  // A hypothetical schema that declares all three is read verbatim: the wider
  // selection exists only because GitHub's own introspection asked for it.
  const wider = fixture(['gh version 2.45.0\n', repositoryPayload({ viewerCanCreateIssues: true,
    viewerCanUpdateIssues: true, viewerCanLabelIssues: false })],
  { capability_fields: ['viewerCanCreateIssues', 'viewerCanUpdateIssues', 'viewerCanLabelIssues'] });
  const widerResult = await createGithubIssueTracker({ identity: IDENTITY, exec_file: wider.execFile }).probe();
  const widerQuery = graphqlCall(wider, 'repository(owner:').args.join(' ');
  assert.ok(widerQuery.includes('viewerCanUpdateIssues') && widerQuery.includes('viewerCanLabelIssues'));
  assert.deepEqual(widerResult.mutation_capabilities, { create_issue: true,
    update_issue: true, label_issue: false });
  assert.deepEqual(widerResult.capability_provenance, { create_issue: 'declared_field',
    update_issue: 'declared_field', label_issue: 'declared_field' });
  assert.equal(labelsQuery(['viewerCanCreateIssues', 'viewerCanUpdateIssues'])
    .includes('viewerCanLabelIssues'), false);

  // An unexpected or failing schema refuses without guessing a field name.
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY,
    exec_file: fixture(['gh version 2.45.0\n'], { introspection: { data: { __type: null } } }).execFile })
    .probe(), { code: 'CAPABILITY_SCHEMA_UNEXPECTED' });
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY,
    exec_file: fixture(['gh version 2.45.0\n'],
    { introspection: { data: { __type: { fields: [{ name: 'id' }] } } } }).execFile })
    .probe(), { code: 'CAPABILITY_SCHEMA_UNEXPECTED' });
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY,
    exec_file: fixture([], { introspection: Object.assign(new Error('boom'), { status: 403 }) }).execFile })
    .labelDiscovery(), { code: 'GH_FORBIDDEN' });
  assert.ok(CAPABILITY_INTROSPECTION_QUERY.includes('__type(name:"Repository")'));
  assert.equal(/mutation\s*\(/.test(CAPABILITY_INTROSPECTION_QUERY), false);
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

// Fixture shaped to the schema verified on 2026-12-05: Repository declares
// viewerPermission and viewerCanCreateIssues only, and label node IDs are
// opaque (LA_kwDO...), exactly as the live repository returns them.
function labelsPayload(overrides = {}) {
  const { labels, capabilities, pageInfo, ...repository } = overrides;
  return {
    data: {
      repository: {
        id: 'R_kgDOWBUbhg',
        nameWithOwner: 'bold-leaps/easy-mcp',
        viewerPermission: 'ADMIN',
        viewerCanCreateIssues: true,
        ...capabilities,
        labels: {
          nodes: labels ?? [
            { id: 'LA_kwDOWBUbhs8AAAADG4UReg', name: 'emcp:report:v1' },
            { id: 'LA_kwDOWBUbhs8AAAADG4US1Q', name: 'emcp:area:terminal' },
            { id: 'LA_kwDOWBUbhs8AAAADG4UTlg', name: 'emcp:op:send-agent-message' },
            { id: 'LA_kwDOWBUbhs8AAAADG4UUmw', name: 'emcp:key:22ad1d6c374c0ab830203a60a006f570' }
          ],
          pageInfo: pageInfo || { hasNextPage: false }
        },
        ...repository
      }
    }
  };
}

test('label discovery selects only schema-verified fields and returns opaque label node IDs', async () => {
  const fake = fixture([labelsPayload()]);
  const tracker = createGithubIssueTracker({ identity: IDENTITY, exec_file: fake.execFile });
  const result = await tracker.labelDiscovery();
  // create_issue is declared by the live API; update_issue and label_issue are
  // not, so they stay undeclared rather than becoming an assumed permission.
  assert.deepEqual(result.mutation_capabilities, { create_issue: true,
    update_issue: null, label_issue: null });
  assert.deepEqual(result.capability_provenance, { create_issue: 'declared_field',
    update_issue: 'undeclared_field', label_issue: 'undeclared_field' });
  assert.equal(result.permission_ceiling, 'ADMIN');
  assert.deepEqual(result.labels.map(label => label.name), ['emcp:report:v1',
    'emcp:area:terminal', 'emcp:op:send-agent-message',
    'emcp:key:22ad1d6c374c0ab830203a60a006f570']);
  assert.deepEqual(fake.calls.map(call => call.args[0]), ['api', 'api']);
  const discovery = graphqlCall(fake, 'labels(first:100)');
  assert.equal(discovery.args.includes('graphql'), true);
  assert.equal(discovery.args.includes(`query=${LABELS_QUERY}`), true);
  assert.deepEqual(discovery.args.slice(-4),
    ['-F', 'owner=bold-leaps', '-F', 'name=easy-mcp']);
  assert.equal(discovery.options.shell, false);
  assert.equal(discovery.args.every(arg => typeof arg === 'string'), true);
  // No GraphQL mutation operation and no mutation field call may appear, and
  // the capability fields the live schema does not declare must not be
  // selected: such a query would be rejected wholesale.
  assert.equal(/(^|[^A-Za-z])mutation\s*\(/.test(LABELS_QUERY), false);
  assert.equal(/(createIssue|updateIssue|addComment|addLabelsToLabelable)\s*\(/.test(LABELS_QUERY), false);
  assert.equal(LABELS_QUERY.includes('viewerMutationCapabilities'), false);
  assert.equal(LABELS_QUERY.includes('viewerCanUpdateIssues'), false);
  assert.equal(LABELS_QUERY.includes('viewerCanLabelIssues'), false);
});

test('label discovery fails closed on unpinned identity, redirect, incomplete pages, and undeclared permissions', async () => {
  const unpinned = fixture([]);
  await assert.rejects(() => createGithubIssueTracker({ exec_file: unpinned.execFile })
    .labelDiscovery({ ...IDENTITY, repository_id: undefined }),
  { code: 'TRACKER_IDENTITY_UNPINNED' });

  const redirect = fixture([labelsPayload({ nameWithOwner: 'other/easy-mcp' })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: redirect.execFile })
    .labelDiscovery(), { code: 'TRACKER_IDENTITY_MISMATCH' });

  const incomplete = fixture([labelsPayload({ labels: [], pageInfo: { hasNextPage: true } })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: incomplete.execFile })
    .labelDiscovery(), { code: 'LABEL_DISCOVERY_INCOMPLETE' });

  const duplicate = fixture([labelsPayload({ labels: [
    { id: 'LA_kwDOWBUbhs8AAAADG4UReg', name: 'emcp:report:v1' },
    { id: 'LA_kwDOWBUbhs8AAAADG4US1Q', name: 'emcp:report:v1' } ] })]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: duplicate.execFile })
    .labelDiscovery(), { code: 'LABEL_DISCOVERY_AMBIGUOUS' });

  const refused = fixture([labelsPayload({ capabilities: { viewerCanCreateIssues: false } })]);
  const refusedResult = await createGithubIssueTracker({ identity: IDENTITY, exec_file: refused.execFile })
    .labelDiscovery();
  assert.equal(refusedResult.mutation_capabilities.create_issue, false);
  assert.equal(refusedResult.capability_provenance.create_issue, 'declared_field');

  const unpermissioned = fixture([labelsPayload({ capabilities: { viewerPermission: null } })]);
  assert.equal((await createGithubIssueTracker({ identity: IDENTITY, exec_file: unpermissioned.execFile })
    .labelDiscovery()).permission_ceiling, 'UNKNOWN');

  const malformed = fixture([labelsPayload({ labels: [
    { id: 'not-a-node-id', name: 'emcp:report:v1' },
    { id: 'LA_kwDOWBUbhs8AAAADG4US1Q', name: 'emcp:area:terminal' },
    { id: 'LA_kwDOWBUbhs8AAAADG4UTlg', name: 'x'.repeat(60) } ] })]);
  const malformedResult = await createGithubIssueTracker({ identity: IDENTITY, exec_file: malformed.execFile })
    .labelDiscovery();
  assert.deepEqual(malformedResult.labels,
    [{ id: 'LA_kwDOWBUbhs8AAAADG4US1Q', name: 'emcp:area:terminal' }]);

  const rejected = fixture([{ errors: [{ message: "Field 'viewerCanUpdateIssues' doesn't exist on type 'Repository'" }] }]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: rejected.execFile })
    .labelDiscovery(), { code: 'GH_API_ERROR' });

  const override = fixture([]);
  await assert.rejects(() => createGithubIssueTracker({ identity: IDENTITY, exec_file: override.execFile })
    .labelDiscovery({ ...IDENTITY, owner: 'other' }), { code: 'TRACKER_IDENTITY_OVERRIDE' });
  assert.equal(override.calls.length, 0);
});
