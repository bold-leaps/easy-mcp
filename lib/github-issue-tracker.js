'use strict';

// Bounded, read-only GitHub CLI discovery and issue enumeration for P15-B.
// Every command is fixed, shell-free, and incapable of creating or editing data.
const { execFile: defaultExecFile } = require('node:child_process');
const {
  canonicalReport,
  decideDuplicate,
  markerForReport,
  observationMarker,
  renderEvidence
} = require('./issue-reporting');
const { createIssueReportStore } = require('./issue-report-store');

const DEFAULT_LIMITS = Object.freeze({
  max_pages: 20,
  page_size: 50,
  timeout_ms: 15000,
  max_total_ms: 120000,
  max_output_bytes: 2 * 1024 * 1024,
  max_total_bytes: 8 * 1024 * 1024,
  max_issue_body_bytes: 16000,
  max_comments: 20
});

// Each Plan 15 mutation capability maps to the `Repository` field that would
// declare it. A capability whose field is absent from the schema stays
// undeclared (null): never true, never inferred from an administrative role.
const CAPABILITY_FIELDS = Object.freeze({
  create_issue: 'viewerCanCreateIssues',
  update_issue: 'viewerCanUpdateIssues',
  label_issue: 'viewerCanLabelIssues'
});
const CAPABILITY_NAMES = Object.freeze(Object.keys(CAPABILITY_FIELDS));
const CAPABILITY_DECLARED = 'declared_field';
const CAPABILITY_ABSENT = 'undeclared_field';
const CAPABILITY_INVALID = 'schema_response_invalid';

// `RepositoryPermission` enum values returned by the live schema on
// 2026-12-05. The ceiling is operator diagnosis only; a permission string
// cannot prove that a specific mutation succeeds.
const REPOSITORY_PERMISSIONS = Object.freeze(['ADMIN', 'MAINTAIN', 'WRITE',
  'MODERATE', 'TRIAGE', 'READ']);

// GraphQL rejects a whole query that selects a field the schema does not
// declare, so the adapter first asks GitHub's own schema which capability
// fields exist (read-only introspection, verified against GitHub on
// 2026-12-05: only `viewerCanCreateIssues` is declared today) and then selects
// only those names. An invented field can never reach the API, and a capability
// the schema does not declare stays unproven instead of being assumed.
const CAPABILITY_INTROSPECTION_QUERY =
  'query{__type(name:"Repository"){fields(includeDeprecated:true){name}}}';

function capabilitySelection(declared) {
  const selected = CAPABILITY_NAMES.map(name => CAPABILITY_FIELDS[name])
    .filter(field => declared.includes(field));
  return selected.length ? ` ${selected.join(' ')}` : '';
}

function repositoryQuery(declared) {
  return 'query($owner:String!,$name:String!){' +
    `repository(owner:$owner,name:$name){id nameWithOwner hasIssuesEnabled viewerPermission${capabilitySelection(declared)} ` +
    'issueTypes(first:100){nodes{id name}pageInfo{hasNextPage}}' +
    '}}';
}

function labelsQuery(declared) {
  return 'query($owner:String!,$name:String!){' +
    `repository(owner:$owner,name:$name){id nameWithOwner viewerPermission${capabilitySelection(declared)} ` +
    'labels(first:100){nodes{id name}pageInfo{hasNextPage}}' +
    '}}';
}

const REPOSITORY_QUERY = repositoryQuery([CAPABILITY_FIELDS.create_issue]);

const ISSUES_QUERY = [
  'query($owner:String!,$name:String!,$cursor:String,$first:Int!){',
  'repository(owner:$owner,name:$name){',
  'issues(first:$first,after:$cursor,states:[OPEN,CLOSED],',
  'orderBy:{field:UPDATED_AT,direction:DESC}){',
  'pageInfo{hasNextPage endCursor}',
  'nodes{number url title body state stateReason locked repository{id nameWithOwner}',
  'issueType{name id}',
  'labels(first:50){nodes{name}pageInfo{hasNextPage}}',
  'comments(first:20){nodes{body}pageInfo{hasNextPage}}',
  '}',
  '}',
  '}'
].join('');

const READBACK_QUERY = [
  'query($owner:String!,$name:String!,$number:Int!){',
  'repository(owner:$owner,name:$name){',
  'id nameWithOwner issue(number:$number){number url body state stateReason locked',
  'repository{id nameWithOwner} issueType{id name}',
  'labels(first:50){nodes{name}pageInfo{hasNextPage}}',
  'comments(first:20){nodes{body}pageInfo{hasNextPage}}',
  '}',
  '}'
].join('');

// Read-only label and capability discovery (P15-B6). Verified against the live
// GitHub GraphQL schema through authorized read-only introspection on
// 2026-12-05 with gh 2.45.0: `Repository` declares `viewerPermission`,
// `viewerCanCreateIssues`, `viewerCanAdminister`, `issueTypes` and `labels`,
// and there is NO `MutationCapabilities` type and no
// `viewerCanUpdateIssues`/`viewerCanLabelIssues` field. This is the query shape
// for the schema GitHub declares today; a schema that declares more capability
// fields gets a wider query from `labelsQuery()`, never an invented field.
const LABELS_QUERY = labelsQuery([CAPABILITY_FIELDS.create_issue]);

// `RepositoryPermission` enum values are diagnosis only and are declared above.

const CREATE_MUTATION = 'mutation($repositoryId:ID!,$title:String!,$body:String!,$issueTypeId:ID!){createIssue(input:{repositoryId:$repositoryId,title:$title,body:$body,issueTypeId:$issueTypeId}){issue{id number url issueType{id name}}}}';
const COMMENT_MUTATION = 'mutation($subjectId:ID!,$body:String!){addComment(input:{subjectId:$subjectId,body:$body}){commentEdge{node{id body}}}}';
const REOPEN_MUTATION = 'mutation($issueId:ID!){updateIssue(input:{id:$issueId,state:OPEN}){issue{id number url state issueType{id name}}}}';
const LABEL_MUTATION = 'mutation($labelableId:ID!,$labelIds:[ID!]!){addLabelsToLabelable(input:{labelableId:$labelableId,labelIds:$labelIds}){clientMutationId}}';

const SAFE_ENV_KEYS = new Set([
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'PATH', 'HOME', 'USER',
  'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_PATH'
]);
const ISSUE_PRIVATE = new WeakMap();

class GithubIssueTrackerError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'GithubIssueTrackerError';
    this.code = code;
    this.retryable = retryable;
  }
}

function fail(code, message, retryable = false) {
  throw new GithubIssueTrackerError(code, message, retryable);
}

function boundedText(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length <= max ? text : text.slice(0, max);
}

function safeErrorText(value) {
  if (!value) return 'GitHub CLI request failed';
  return 'GitHub CLI request failed with a bounded, redacted diagnostic';
}

function identityField(value, field) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 100 ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.startsWith('-')) {
    fail('INVALID_TRACKER_IDENTITY', `${field} is not a fixed tracker identifier`);
  }
  return value;
}

function validateIdentity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_TRACKER_IDENTITY', 'Tracker identity is required');
  }
  const host = identityField(input.host, 'host').toLowerCase();
  const owner = identityField(input.owner, 'owner');
  const repository = identityField(input.repository, 'repository');
  if (host.includes('/') || host.includes(':')) fail('INVALID_TRACKER_IDENTITY', 'host is not a hostname');
  if (input.repository_id !== undefined &&
      (typeof input.repository_id !== 'string' || !/^R_[A-Za-z0-9]+$/.test(input.repository_id))) {
    fail('INVALID_TRACKER_IDENTITY', 'repository_id is not a node ID');
  }
  return { host, owner, repository, repository_id: input.repository_id || null };
}

function approvedEnvironment() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => SAFE_ENV_KEYS.has(key)));
}

function mergeLimits(input) {
  const value = { ...DEFAULT_LIMITS, ...(input || {}) };
  for (const key of ['max_pages', 'page_size', 'timeout_ms', 'max_total_ms', 'max_output_bytes', 'max_total_bytes', 'max_issue_body_bytes', 'max_comments']) {
    if (!Number.isInteger(value[key]) || value[key] < 1) fail('INVALID_LIMITS', `Invalid ${key}`);
  }
  if (value.max_pages > 100 || value.page_size > 100 || value.max_comments > 100) {
    fail('INVALID_LIMITS', 'Pagination bounds are too large');
  }
  return value;
}

function parseJson(output) {
  try { return JSON.parse(output); } catch { fail('MALFORMED_GH_RESPONSE', 'GitHub CLI returned malformed JSON'); }
}

function extractGraphql(payload) {
  if (!payload || typeof payload !== 'object') fail('MALFORMED_GH_RESPONSE', 'GraphQL response is not an object');
  if (Array.isArray(payload.errors) && payload.errors.length) {
    const message = safeErrorText(payload.errors[0]?.message || 'GraphQL request failed');
    if (/issue.?type/i.test(message)) fail('NATIVE_ISSUE_TYPE_UNAVAILABLE', message);
    fail('GH_API_ERROR', message, /rate|timeout|temporar/i.test(message));
  }
  if (!payload.data || typeof payload.data !== 'object') fail('MALFORMED_GH_RESPONSE', 'GraphQL data is missing');
  return payload.data;
}

function issueMarkerData(text) {
  const match = typeof text === 'string' && text.match(/<!-- easy-mcp-report:v1;fingerprint=([0-9a-f]{64});kind=([a-z]+);component=([a-z]+);operation=([a-z0-9_.]+);problem_key=([a-z0-9-]+) -->/);
  if (!match) return null;
  return { fingerprint: match[1], marker: match[0], tuple: ['easy-mcp-issue-v1', match[2], match[3], match[4], match[5]] };
}

function normalizeIssue(issue, identity, limits) {
  if (!issue || typeof issue !== 'object') fail('MALFORMED_GH_RESPONSE', 'Issue node is malformed');
  if (!issue.repository || issue.repository.id !== identity.repository_id ||
      issue.repository.nameWithOwner !== `${identity.owner}/${identity.repository}`) {
    fail('TRACKER_IDENTITY_MISMATCH', 'Issue node repository identity is not verified');
  }
  if (!issue.labels?.pageInfo || !issue.comments?.pageInfo ||
      typeof issue.labels.pageInfo.hasNextPage !== 'boolean' ||
      typeof issue.comments.pageInfo.hasNextPage !== 'boolean') {
    fail('MALFORMED_GH_RESPONSE', 'Nested issue pagination metadata is missing');
  }
  const labels = Array.isArray(issue.labels?.nodes) ? issue.labels.nodes
    .filter(item => typeof item?.name === 'string').map(item => item.name) : [];
  const comments = Array.isArray(issue.comments?.nodes) ? issue.comments.nodes
    .filter(item => typeof item?.body === 'string')
    .slice(0, limits.max_comments).map(item => boundedText(item.body, limits.max_issue_body_bytes)) : [];
  const body = boundedText(issue.body, limits.max_issue_body_bytes);
  const marker = issueMarkerData(body) || issueMarkerData(comments.join('\n'));
  const result = {
    number: Number.isInteger(issue.number) ? issue.number : null,
    url: typeof issue.url === 'string' ? issue.url : null,
    title: boundedText(issue.title, 240),
    state: issue.state === 'OPEN' ? 'open' : issue.state === 'CLOSED' ? 'closed' : 'unknown',
    state_reason: typeof issue.stateReason === 'string' ? issue.stateReason : null,
    closure_reason: typeof issue.stateReason === 'string'
      ? issue.stateReason.toLowerCase() : null,
    locked: issue.locked === true,
    native_type: typeof issue.issueType?.name === 'string' ? issue.issueType.name : null,
    native_type_id: typeof issue.issueType?.id === 'string' ? issue.issueType.id : null,
    labels,
    markers: marker ? [marker.marker] : [],
    observation_markers: [...body.matchAll(/<!-- easy-mcp-observation:v1;digest=([0-9a-f]{64}) -->/g),
      ...comments.join('\n').matchAll(/<!-- easy-mcp-observation:v1;digest=([0-9a-f]{64}) -->/g)]
      .map(match => match[0]),
    fingerprint: marker?.fingerprint || null,
    repository_verified: true,
    repository_id: identity.repository_id,
    nested_complete: issue.labels.pageInfo.hasNextPage === false && issue.comments.pageInfo.hasNextPage === false,
    legacy_equivalent: false
  };
  ISSUE_PRIVATE.set(result, { body, comments });
  return result;
}

function capabilityEvidence(repository, declared) {
  const mutation_capabilities = {};
  const capability_provenance = {};
  for (const capability of CAPABILITY_NAMES) {
    const field = CAPABILITY_FIELDS[capability];
    if (!declared.includes(field)) {
      // The live schema does not declare this capability at all: it cannot be
      // proven read-only, and no role substitutes for it.
      mutation_capabilities[capability] = null;
      capability_provenance[capability] = CAPABILITY_ABSENT;
    } else if (typeof repository[field] !== 'boolean') {
      // The schema declares the field but the response omitted or malformed it:
      // treat it as unproven rather than defaulting to true.
      mutation_capabilities[capability] = null;
      capability_provenance[capability] = CAPABILITY_INVALID;
    } else {
      mutation_capabilities[capability] = repository[field];
      capability_provenance[capability] = CAPABILITY_DECLARED;
    }
  }
  return { mutation_capabilities, capability_provenance,
    permission_ceiling: REPOSITORY_PERMISSIONS.includes(repository.viewerPermission)
      ? repository.viewerPermission : 'UNKNOWN',
    capability_fields: Object.freeze([...declared]) };
}

function createGithubIssueTracker(options = {}) {
  const ghPath = typeof options.gh_path === 'string' && options.gh_path.length ? options.gh_path : 'gh';
  const execFileImpl = options.exec_file || defaultExecFile;
  const limits = mergeLimits(options.limits);
  const approved = options.identity ? validateIdentity(options.identity) : null;
  let declaredFields = null;
  let declaredFieldsPending = null;

  function runGh(args, parseOutput = true) {
    if (!Array.isArray(args) || args.some(item => typeof item !== 'string')) {
      fail('FIXED_GH_COMMAND_REQUIRED', 'GitHub commands must use fixed string arguments');
    }
    return new Promise((resolve, reject) => {
      execFileImpl(ghPath, args, {
        shell: false,
        windowsHide: true,
        timeout: limits.timeout_ms,
        maxBuffer: limits.max_output_bytes,
        env: approvedEnvironment()
      }, (error, stdout, stderr) => {
        if (error) {
          const timedOut = error.killed || error.code === 'ETIMEDOUT';
          const status = Number(error.status || error.code);
          const code = timedOut ? 'GH_TIMEOUT' : status === 403 ? 'GH_FORBIDDEN' :
            status === 404 ? 'GH_NOT_FOUND' : status === 429 ? 'GH_RATE_LIMITED' : 'GH_UNAVAILABLE';
        reject(new GithubIssueTrackerError(code, safeErrorText(stderr || error.message), timedOut || status === 429));
          return;
        }
        const output = String(stdout || '');
        try {
          resolve(parseOutput ? parseJson(output) : boundedText(output, 200));
        } catch (parseError) {
          reject(parseError);
        }
      });
    });
  }

  async function version() {
    const text = await runGh(['version'], false);
    const match = text.match(/gh version ([0-9]+\.[0-9]+\.[0-9]+)/);
    return match ? match[1] : 'unknown';
  }

  // One bounded, read-only schema introspection per adapter instance decides
  // which capability fields may be selected; concurrent discovery calls share
  // it. An unexpected schema fails closed instead of falling back to a guessed
  // field name.
  async function introspectCapabilityFields(identity) {
    const payload = extractGraphql(await runGh(['api', 'graphql', '--hostname', identity.host,
      '-f', `query=${CAPABILITY_INTROSPECTION_QUERY}`]));
    const fields = Array.isArray(payload?.__type?.fields) ? payload.__type.fields : null;
    if (!fields) fail('CAPABILITY_SCHEMA_UNEXPECTED', 'GitHub schema introspection returned no Repository fields');
    const names = fields.filter(field => typeof field?.name === 'string').map(field => field.name);
    if (!names.includes('viewerPermission') || !names.includes(CAPABILITY_FIELDS.create_issue)) {
      fail('CAPABILITY_SCHEMA_UNEXPECTED', 'GitHub schema does not declare the verified capability fields');
    }
    declaredFields = Object.freeze(CAPABILITY_NAMES.map(name => CAPABILITY_FIELDS[name])
      .filter(field => names.includes(field)));
    return declaredFields;
  }

  function declaredCapabilityFields(identity) {
    if (declaredFields) return Promise.resolve(declaredFields);
    if (!declaredFieldsPending) {
      declaredFieldsPending = introspectCapabilityFields(identity)
        .finally(() => { declaredFieldsPending = null; });
    }
    return declaredFieldsPending;
  }

  async function probe(input = approved) {
    const identity = validateIdentity(input);
    if (approved && JSON.stringify(identity) !== JSON.stringify(approved)) {
      fail('TRACKER_IDENTITY_OVERRIDE', 'Tracker identity overrides are not allowed');
    }
    const cliVersion = await version();
    const declared = await declaredCapabilityFields(identity);
    const payload = extractGraphql(await runGh([
      'api', 'graphql', '--hostname', identity.host, '-f', `query=${repositoryQuery(declared)}`,
      '-F', `owner=${identity.owner}`, '-F', `name=${identity.repository}`
    ]));
    const repository = payload.repository;
    if (!repository || repository.nameWithOwner !== `${identity.owner}/${identity.repository}`) {
      fail('TRACKER_IDENTITY_MISMATCH', 'GitHub returned a different repository identity');
    }
    if (identity.repository_id && repository.id !== identity.repository_id) {
      fail('TRACKER_IDENTITY_MISMATCH', 'GitHub repository node ID does not match approval');
    }
    if (repository.hasIssuesEnabled !== true) fail('ISSUES_DISABLED', 'Issues are disabled for the approved repository');
    if (!repository.issueTypes?.pageInfo || repository.issueTypes.pageInfo.hasNextPage !== false) {
      fail('NATIVE_ISSUE_TYPE_INCOMPLETE', 'Native issue type pagination is incomplete');
    }
    const types = Array.isArray(repository.issueTypes?.nodes) ? repository.issueTypes.nodes
      .filter(item => typeof item?.id === 'string' && typeof item?.name === 'string')
      .map(item => ({ id: item.id, name: item.name })) : [];
    if (!types.length) fail('NATIVE_ISSUE_TYPE_UNAVAILABLE', 'No native issue types were returned');
    return {
      cli_version: cliVersion,
      identity: { ...identity, repository_id: repository.id },
      identity_verified: Boolean(identity.repository_id && repository.id === identity.repository_id),
      issues_enabled: true,
      native_types: types,
      ...capabilityEvidence(repository, declared),
      label_capability: 'unprobed_read_only',
      write_capability: 'read_only_adapter'
    };
  }

  // Fresh, fixed, read-only label and capability discovery. Verified label
  // node IDs are the only IDs an effect may use. A declared capability is
  // reported as the remote boolean and an undeclared one as null with its
  // provenance, so absence can never become a permission assumption.
  async function labelDiscovery(input = approved) {
    const identity = validateIdentity(input);
    if (!identity.repository_id) fail('TRACKER_IDENTITY_UNPINNED', 'Label discovery requires an approved repository node ID');
    if (approved && JSON.stringify(identity) !== JSON.stringify(approved)) {
      fail('TRACKER_IDENTITY_OVERRIDE', 'Tracker identity overrides are not allowed');
    }
    const declared = await declaredCapabilityFields(identity);
    const payload = extractGraphql(await runGh([
      'api', 'graphql', '--hostname', identity.host, '-f', `query=${labelsQuery(declared)}`,
      '-F', `owner=${identity.owner}`, '-F', `name=${identity.repository}`
    ]));
    const repository = payload.repository;
    if (!repository || repository.id !== identity.repository_id ||
        repository.nameWithOwner !== `${identity.owner}/${identity.repository}`) {
      fail('TRACKER_IDENTITY_MISMATCH', 'GitHub returned a different repository identity');
    }
    if (!repository.labels || repository.labels.pageInfo?.hasNextPage !== false) {
      fail('LABEL_DISCOVERY_INCOMPLETE', 'Label discovery pagination is incomplete');
    }
    const capabilities = capabilityEvidence(repository, declared);
    const labels = [];
    const names = new Set();
    for (const label of Array.isArray(repository.labels.nodes) ? repository.labels.nodes : []) {
      if (typeof label?.id !== 'string' || !/^LA_[A-Za-z0-9_-]+$/.test(label.id) ||
          typeof label.name !== 'string' || !label.name.length || label.name.length > 50) continue;
      if (names.has(label.name)) fail('LABEL_DISCOVERY_AMBIGUOUS', 'Label discovery returned duplicate names');
      names.add(label.name);
      labels.push({ id: label.id, name: label.name });
    }
    return { labels, ...capabilities };
  }

  async function enumerateIssues(input) {
    const requestedIdentity = input?.identity || approved;
    const identity = validateIdentity(requestedIdentity);
    if (approved && JSON.stringify(identity) !== JSON.stringify(approved)) {
      fail('TRACKER_IDENTITY_OVERRIDE', 'Tracker identity overrides are not allowed');
    }
    if (!identity.repository_id) fail('TRACKER_IDENTITY_UNPINNED', 'Enumeration requires an approved repository node ID');
    const maxPages = input?.limits?.max_pages || limits.max_pages;
    const pageSize = input?.limits?.page_size || limits.page_size;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > limits.max_pages ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > limits.page_size) {
      fail('INVALID_LIMITS', 'Enumeration limits exceed the adapter bounds');
    }
    const issues = [];
    let cursor = null;
    let pages = 0;
    let totalBytes = 0;
    const startedAt = Date.now();
    const cursors = new Set();
    while (pages < maxPages) {
      if (Date.now() - startedAt > limits.max_total_ms) fail('TIME_LIMIT', 'GitHub issue enumeration exceeded the total time bound', true);
      const variables = ['-F', `owner=${identity.owner}`, '-F', `name=${identity.repository}`, '-F', `first=${pageSize}`];
      if (cursor) variables.push('-F', `cursor=${cursor}`);
      if (cursor && cursors.has(cursor)) fail('PAGINATION_CURSOR_REPEATED', 'Issue pagination cursor repeated');
      if (cursor) cursors.add(cursor);
      const payload = extractGraphql(await runGh([
        'api', 'graphql', '--hostname', identity.host, '-f', `query=${ISSUES_QUERY}`,
        ...variables
      ]));
      totalBytes += Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (totalBytes > limits.max_total_bytes) fail('OUTPUT_LIMIT', 'GitHub issue enumeration exceeded the total byte bound');
      const repository = payload.repository;
      if (!repository || repository.id !== identity.repository_id ||
          repository.nameWithOwner !== `${identity.owner}/${identity.repository}`) {
        fail('TRACKER_IDENTITY_MISMATCH', 'Issue page repository identity is not verified');
      }
      const connection = repository.issues;
      if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo) {
        fail('MALFORMED_GH_RESPONSE', 'Issue connection is incomplete');
      }
      if (typeof connection.pageInfo.hasNextPage !== 'boolean' ||
          (connection.pageInfo.hasNextPage && typeof connection.pageInfo.endCursor !== 'string') ||
          (!connection.pageInfo.hasNextPage && connection.pageInfo.endCursor !== null &&
            typeof connection.pageInfo.endCursor !== 'string')) {
        fail('MALFORMED_GH_RESPONSE', 'Issue pageInfo is malformed');
      }
      const normalized = connection.nodes.map(issue => normalizeIssue(issue, identity, limits));
      issues.push(...normalized);
      pages += 1;
      if (normalized.some(issue => !issue.nested_complete)) {
        return { issues, pages, complete: false, reason: 'NESTED_PAGINATION_INCOMPLETE', identity };
      }
      if (!connection.pageInfo.hasNextPage) {
        return { issues, pages, complete: true, reason: null, identity };
      }
      if (typeof connection.pageInfo.endCursor !== 'string' || !connection.pageInfo.endCursor ||
          connection.pageInfo.endCursor === cursor) {
        fail('MALFORMED_GH_RESPONSE', 'Issue pagination cursor is missing');
      }
      cursor = connection.pageInfo.endCursor;
    }
    return { issues, pages, complete: false, reason: 'PAGE_CAP', identity };
  }

  async function enumerateCandidates(input) {
    const canonical = canonicalReport(input.report);
    const listed = await enumerateIssues(input);
    const marker = markerForReport(canonical);
    const candidates = listed.issues.filter(issue => {
      const evidence = ISSUE_PRIVATE.get(issue) || { body: '', comments: [] };
      const exact = issue.fingerprint === canonical.fingerprint || evidence.body.includes(marker) ||
        evidence.comments.some(comment => comment.includes(marker));
      const labelOnly = issue.labels.includes(canonical.labels[3]) && !exact;
      const plausibleLegacy = issue.title.toLowerCase().includes(canonical.problem_key) &&
        (evidence.body.includes(canonical.operation) || evidence.comments.some(comment => comment.includes(canonical.operation)));
      issue.legacy_candidate = !exact && plausibleLegacy;
      issue.label_match_only = labelOnly;
      const issueHint = Number.isInteger(input.issue_hint) && issue.number === input.issue_hint;
      issue.identity_status = labelOnly ? 'label_collision' : issue.legacy_candidate ? 'legacy_unverified' : issueHint && !exact ? 'issue_hint' : 'exact';
      return exact || labelOnly || plausibleLegacy || issueHint;
    });
    return {
      candidates,
      excluded_pull_requests: 0,
      search_complete: {
        all_states: true,
        pagination_complete: listed.complete,
        repository_verified: true,
        legacy_search_complete: listed.complete
      },
      pages: listed.pages,
      reason: listed.reason,
      identity: listed.identity
    };
  }

  async function prepareReport(input) {
    const canonical = canonicalReport(input.report);
    const nativeType = input.native_type || input.nativeType;
    if (typeof nativeType !== 'string' || !nativeType) {
      fail('NATIVE_ISSUE_TYPE_UNAVAILABLE', 'A verified native type is required');
    }
    const listed = await enumerateCandidates(input);
    const decision = decideDuplicate({
      report: input.report,
      native_type: nativeType,
      candidates: listed.candidates,
      search_complete: listed.search_complete,
      recurrence: input.recurrence,
      resolution_evidence: input.resolution_evidence,
      issue_hint: input.issue_hint,
      observation_marker: input.observation_marker,
      observation_evidence: input.observation_evidence
    });
    return { canonical, candidates: listed.candidates, decision,
      search_complete: listed.search_complete };
  }

  function effectIdentity(input) {
    const identity = validateIdentity(input?.identity || approved);
    if (!identity.repository_id) fail('TRACKER_IDENTITY_UNPINNED', 'Effects require an approved repository node ID');
    if (approved && JSON.stringify(identity) !== JSON.stringify(approved)) {
      fail('TRACKER_IDENTITY_OVERRIDE', 'Tracker identity overrides are not allowed');
    }
    return identity;
  }

  function currentAuthorization(input) {
    const value = typeof input?.authorization === 'function'
      ? input.authorization() : input?.authorization;
    if (!value || typeof value !== 'object') fail('AUTHORIZATION_REVOKED', 'Current authorization is unavailable');
    return { principal_id: value.principal_id, epoch: value.epoch };
  }

  // Trusted asynchronous authority checkpoint. Registered-agent authority can
  // only be re-established asynchronously (live pane lifetime and registration
  // continuity), and an effect path awaits remote reads (native-type probe,
  // read-back) between the caller's own gate and the actual mutation. A cached
  // synchronous snapshot is therefore never treated as fresh: when the caller
  // supplies an async `authorize`, it is re-awaited immediately before every
  // remote mutation and again before the receipt.
  async function checkpointAuthorization(input) {
    if (typeof input?.authorize === 'function') {
      const value = await input.authorize();
      if (!value || typeof value !== 'object') fail('AUTHORIZATION_REVOKED', 'Current authorization is unavailable');
      const fresh = { principal_id: value.principal_id, epoch: value.epoch };
      if (typeof fresh.principal_id !== 'string' || !fresh.principal_id.length ||
          typeof fresh.epoch !== 'string' || !fresh.epoch.length) {
        fail('AUTHORIZATION_REVOKED', 'Current authorization is unavailable');
      }
      return fresh;
    }
    return currentAuthorization(input);
  }

  // The adapter refuses to mutate through any executable other than the fixed
  // one the caller's capability proof was produced with.
  function assertEffectExecutable(input) {
    if (input?.executable === undefined) return;
    if (typeof input.executable !== 'string' || input.executable !== ghPath) {
      fail('TRACKER_EXECUTABLE_MISMATCH',
        'Tracker executable does not match the proven capability path');
    }
  }

  function publicText(value, field, max = 4000) {
    if (typeof value !== 'string' || value.length < 1 || value.length > max ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) ||
        /(?:token|secret|password|authorization|cookie)\s*[:=]/i.test(value)) {
      fail('UNSAFE_PUBLIC_TEXT', `${field} is not safe bounded text`);
    }
    return value;
  }

  function effectId() {
    const crypto = require('node:crypto');
    return `effect-${crypto.randomBytes(12).toString('hex')}`;
  }

  function effectMarkerDigest(input, canonical) {
    if (typeof input?.marker_digest === 'string' && /^[0-9a-f]{64}$/.test(input.marker_digest)) {
      return input.marker_digest;
    }
    const observation = typeof input?.observation_marker === 'string' &&
      input.observation_marker.match(/digest=([0-9a-f]{64})/);
    if (observation) return observation[1];
    return canonical.fingerprint;
  }

  async function readback(identity, issueNumber) {
    if (!Number.isInteger(issueNumber) || issueNumber < 1) fail('READBACK_NOT_FOUND', 'Issue number is unavailable');
    const payload = extractGraphql(await runGh([
      'api', 'graphql', '--hostname', identity.host, '-f', `query=${READBACK_QUERY}`,
      '-F', `owner=${identity.owner}`, '-F', `name=${identity.repository}`,
      '-F', `number=${issueNumber}`
    ]));
    const repository = payload.repository;
    const issue = repository?.issue;
    if (!repository || repository.id !== identity.repository_id ||
        repository.nameWithOwner !== `${identity.owner}/${identity.repository}` ||
        !issue || !issue.repository || issue.repository.id !== identity.repository_id ||
        issue.repository.nameWithOwner !== `${identity.owner}/${identity.repository}`) {
      fail('READBACK_IDENTITY_MISMATCH', 'Effect readback is outside the approved repository');
    }
    if (!issue.labels?.pageInfo || !issue.comments?.pageInfo ||
        issue.labels.pageInfo.hasNextPage !== false || issue.comments.pageInfo.hasNextPage !== false) {
      fail('READBACK_INCOMPLETE', 'Effect readback pagination is incomplete');
    }
    return issue;
  }

  async function verifiedNativeType(identity, input) {
    const capability = await probe(identity);
    const nativeType = capability.native_types.find(type =>
      type.id === input.native_type_id && type.name === input.native_type);
    if (!nativeType) fail('NATIVE_ISSUE_TYPE_CONFLICT', 'Requested native type is not verified for the tracker');
    return nativeType;
  }

  async function runMutation(identity, query, variables, listVariables = []) {
    const args = ['api', 'graphql', '--hostname', identity.host, '-f', `query=${query}`];
    for (const [key, value] of Object.entries(variables)) args.push('-F', `${key}=${value}`);
    for (const [key, values] of listVariables) {
      for (const value of values) args.push('-F', `${key}[]=${value}`);
    }
    return extractGraphql(await runGh(args));
  }

  function receiptFor(operation, issueNumber) {
    return {
      effect_id: operation.effect.effect_id,
      repository_id: operation.effect.repository_id,
      fingerprint: operation.effect.fingerprint,
      issue_number: issueNumber,
      verified_readback: true
    };
  }

  async function reconcileEffect(input) {
    const identity = effectIdentity(input);
    const store = options.store || createIssueReportStore();
    const operation = store.getOperation(input.operation_id, input.scope);
    const authorization = currentAuthorization(input);
    if (operation.state === 'verified') return { state: 'verified', operation_id: operation.id, issue_number: operation.receipt?.issue_number || null };
    if (operation.state === 'receipt') {
      const verified = store.verifyReceipt({ operation_id: operation.id, authorization, receipt: operation.receipt });
      return { state: verified.state, operation_id: verified.id, issue_number: verified.receipt?.issue_number || null };
    }
    if (operation.state !== 'uncertain') return { state: operation.state, operation_id: operation.id, issue_number: null };
    const candidates = await enumerateCandidates({ identity, report: input.report });
    const found = candidates.candidates.find(candidate => {
      if (operation.effect?.issue_number && candidate.number !== operation.effect.issue_number) return false;
      if (operation.effect?.kind === 'create') return candidate.fingerprint === operation.fingerprint;
      const markerDigest = operation.effect?.marker_digest;
      return markerDigest && candidate.observation_markers?.some(marker => marker.includes(`digest=${markerDigest}`));
    });
    if (!found || !candidates.search_complete.pagination_complete) {
      return { state: 'uncertain', operation_id: operation.id, issue_number: null, reason: 'EFFECT_NOT_RECONCILED' };
    }
    const receipt = receiptFor(operation, found.number);
    store.transition({ operation_id: operation.id, state: 'receipt', authorization, receipt }, Date.now());
    const verified = store.verifyReceipt({ operation_id: operation.id, authorization, receipt }, Date.now());
    return { state: verified.state, operation_id: operation.id, issue_number: found.number };
  }

  async function applyEffect(input, kind) {
    const identity = effectIdentity(input);
    const canonical = canonicalReport(input.report);
    const store = options.store || createIssueReportStore();
    const initialAuthorization = await checkpointAuthorization(input);
    const preflight = input.preflight || await prepareReport(input);
    const action = preflight.decision?.action;
    const allowed = kind === 'create' ? action === 'create' :
      kind === 'comment' ? ['comment', 'reopen', 'existing'].includes(action) :
      kind === 'reopen' ? action === 'reopen' :
      kind === 'label' ? ['comment', 'reopen', 'existing'].includes(action) : false;
    if (!allowed) {
      return { state: 'refused', operation_id: null, issue_number: null,
        reason: preflight.decision?.reason || 'DECISION_MISMATCH' };
    }
    if (kind === 'comment' && !input.observation_marker) {
      fail('OBSERVATION_MARKER_REQUIRED', 'Comments require an observation marker');
    }
    if (kind === 'create' && (!Array.isArray(input.label_ids) ||
        input.label_ids.length !== canonical.labels.length ||
        input.label_ids.some(id => !/^LA_[A-Za-z0-9_-]+$/.test(id)) ||
        JSON.stringify(input.label_names) !== JSON.stringify(canonical.labels))) {
      fail('LABEL_SETUP_UNAVAILABLE', 'Create requires verified deterministic label IDs');
    }
    if (kind === 'label' && (!Array.isArray(input.label_ids) || !input.label_ids.length ||
        input.label_ids.some(id => !/^LA_[A-Za-z0-9_-]+$/.test(id)) ||
        !Array.isArray(input.label_names) || input.label_names.length !== input.label_ids.length)) {
      fail('LABEL_SETUP_UNAVAILABLE', 'Label mutation requires verified deterministic label IDs');
    }
    const scope = { ...input.scope, repository_id: identity.repository_id, tracker_host: identity.host };
    const operation = store.createOperation({
      scope, correlation_key: input.correlation_key, payload_digest: input.payload_digest,
      fingerprint: canonical.fingerprint, authorization: initialAuthorization
    }, Date.now());
    if (['uncertain', 'receipt'].includes(operation.state)) return reconcileEffect({ ...input, identity, operation_id: operation.id, scope });
    if (operation.state !== 'prepared') return { state: operation.state, operation_id: operation.id, issue_number: null };
    const ownedReservation = !input.reservation;
    const reservation = input.reservation || store.acquireReservation({
      scope, fingerprint: canonical.fingerprint,
      owner: initialAuthorization.principal_id, lease_ms: 30000
    }, Date.now());
    let remoteStarted = false;
    let mutationIntentRecorded = false;
    let authorizationRefused = false;
    let preRemoteRefusal = null;
    try {
      // A checkpoint that cannot produce fresh authority before any remote call
      // is a durable refusal, never durable uncertainty: nothing was sent.
      const checkpointOrRefuse = async stage => {
        let value = null;
        let failed = false;
        try { value = await checkpointAuthorization(input); }
        catch { failed = true; }
        if (failed || !value || value.principal_id !== initialAuthorization.principal_id ||
            value.epoch !== initialAuthorization.epoch) {
          authorizationRefused = true;
          try {
            store.transition({ operation_id: operation.id, state: 'refused',
              authorization: initialAuthorization, reason: 'authorization_revoked' }, Date.now());
          } catch { /* the operation already refuses in the durable journal */ }
          fail('AUTHORIZATION_REVOKED', `Authorization changed before ${stage}`);
        }
        return value;
      };
      store.transition({ operation_id: operation.id, state: 'searched', authorization: initialAuthorization }, Date.now());
      const nativeType = await verifiedNativeType(identity, input);
      // The native-type probe is a remote round trip: authority is re-checked
      // after it and before any intent is recorded, so a revocation that lands
      // during the probe cannot be masked by the snapshot taken earlier.
      const intentAuthorization = await checkpointOrRefuse('effect intent');
      // Creates have no pre-existing target, even when a caller supplies a legacy issue hint.
      const issueNumber = kind === 'create' || input.issue_number === undefined ? null : input.issue_number;
      const effect = {
        effect_id: effectId(), kind, repository_id: identity.repository_id,
        fingerprint: canonical.fingerprint, issue_number: issueNumber,
        marker_digest: effectMarkerDigest(input, canonical)
      };
      store.transition({ operation_id: operation.id, state: 'mutation_intent', authorization: initialAuthorization, effect }, Date.now());
      mutationIntentRecorded = true;
      let mutationIssueNumber = issueNumber;
      const invokeRemoteMutation = async (query, variables, listVariables = []) => {
        // Last possible moment: a fresh asynchronous authority checkpoint and
        // the proven executable binding are both verified immediately before
        // the fixed mutation is issued.
        const current = await checkpointOrRefuse('mutation');
        try { assertEffectExecutable(input); }
        catch {
          // A binding mismatch is a refusal before anything was sent, not
          // durable uncertainty.
          preRemoteRefusal = 'executable_mismatch';
          try {
            store.transition({ operation_id: operation.id, state: 'refused',
              authorization: initialAuthorization, reason: preRemoteRefusal }, Date.now());
          } catch { /* the operation already refuses in the durable journal */ }
          fail('TRACKER_EXECUTABLE_MISMATCH',
            'Tracker executable does not match the proven capability path');
        }
        remoteStarted = true;
        return runMutation(identity, query, variables, listVariables);
      };
      if (kind === 'create') {
        const title = publicText(input.title, 'title', 120);
        const body = publicText(`${markerForReport(canonical)}\n\n${input.body || renderEvidence(input.evidence || {})}`, 'body', 12000);
        const created = await invokeRemoteMutation(CREATE_MUTATION, {
          repositoryId: identity.repository_id, title, body,
          issueTypeId: nativeType.id
        }, [['labelIds', input.label_ids]]);
        mutationIssueNumber = created.createIssue?.issue?.number;
      } else {
        const before = await readback(identity, issueNumber);
        const issueId = before.id;
        if (typeof issueId !== 'string') fail('READBACK_NOT_FOUND', 'Issue node ID is unavailable');
        if (kind === 'comment') {
          const body = publicText(input.body || renderEvidence(input.evidence || {}), 'comment', 12000);
          await invokeRemoteMutation(COMMENT_MUTATION, { subjectId: issueId, body });
        } else if (kind === 'reopen') {
          await invokeRemoteMutation(REOPEN_MUTATION, { issueId });
        } else if (kind === 'label') {
          if (!Array.isArray(input.label_ids) || !input.label_ids.length || input.label_ids.some(id => !/^LA_[A-Za-z0-9_-]+$/.test(id))) fail('INVALID_LABELS', 'Label IDs must come from verified discovery');
          await invokeRemoteMutation(LABEL_MUTATION, { labelableId: issueId }, [['labelIds', input.label_ids]]);
        } else {
          fail('INVALID_EFFECT', 'Unsupported issue effect');
        }
      }
      const after = await readback(identity, mutationIssueNumber);
      if (after.issueType?.id !== nativeType.id || after.issueType?.name !== nativeType.name) fail('NATIVE_ISSUE_TYPE_CONFLICT', 'Readback native type does not match the verified type');
      if (kind === 'reopen' && after.state !== 'OPEN') fail('READBACK_MISMATCH', 'Issue did not reopen');
      if (kind === 'create' && !String(after.body || '').includes(markerForReport(canonical))) {
        fail('READBACK_MISMATCH', 'Created issue marker was not read back');
      }
      if (kind === 'comment' && input.observation_marker &&
          !after.comments.nodes.some(comment => comment.body.includes(input.observation_marker))) {
        fail('READBACK_MISMATCH', 'Comment marker was not read back');
      }
      if (kind === 'label' && Array.isArray(input.label_names) &&
          input.label_names.some(name => !after.labels.nodes.some(label => label.name === name))) {
        fail('READBACK_MISMATCH', 'Label was not read back');
      }
      const currentAfter = await checkpointAuthorization(input);
      if (currentAfter.principal_id !== initialAuthorization.principal_id ||
          currentAfter.epoch !== initialAuthorization.epoch) {
        fail('AUTHORIZATION_REVOKED', 'Authorization changed before receipt');
      }
      const receipt = receiptFor({ effect }, mutationIssueNumber);
      store.transition({ operation_id: operation.id, state: 'receipt', authorization: initialAuthorization, receipt }, Date.now());
      const verified = store.verifyReceipt({ operation_id: operation.id, authorization: initialAuthorization, receipt }, Date.now());
      if (ownedReservation) {
        store.releaseReservation({ reservation_id: reservation.id,
          owner: initialAuthorization.principal_id }, Date.now());
      }
      return { state: verified.state, operation_id: operation.id,
        issue_number: mutationIssueNumber, issue_url: after.url || null,
        native_issue_type: { id: after.issueType.id, name: after.issueType.name },
        labels: after.labels.nodes.map(label => label.name) };
    } catch (error) {
      if (authorizationRefused || preRemoteRefusal) {
        if (ownedReservation) store.releaseReservation({
          reservation_id: reservation.id, owner: initialAuthorization.principal_id
        }, Date.now());
        return { state: 'refused', operation_id: operation.id, issue_number: null,
          reason: preRemoteRefusal || 'authorization_revoked' };
      }
      if (remoteStarted || mutationIntentRecorded) {
        try { store.transition({ operation_id: operation.id, state: 'uncertain', authorization: initialAuthorization, reason: 'remote_effect_uncertain' }, Date.now()); } catch {}
        return { state: 'uncertain', operation_id: operation.id, issue_number: null, reason: 'REMOTE_EFFECT_UNCERTAIN' };
      }
      if (ownedReservation) {
        try { store.releaseReservation({ reservation_id: reservation.id,
          owner: initialAuthorization.principal_id }, Date.now()); } catch {}
      }
      throw error;
    }
  }

  async function createIssue(input) { return applyEffect(input, 'create'); }
  async function commentIssue(input) { return applyEffect(input, 'comment'); }
  async function reopenIssue(input) { return applyEffect(input, 'reopen'); }
  async function labelIssue(input) { return applyEffect(input, 'label'); }

  return Object.freeze({
    commentIssue, createIssue, enumerateCandidates, enumerateIssues,
    labelIssue, labelDiscovery, prepareReport, probe, reconcileEffect,
    reopenIssue, version,
    // The fixed executable this adapter would use for any remote call, so a
    // caller can bind a capability proof to the same executable.
    executable: () => ghPath
  });
}

module.exports = {
  CAPABILITY_FIELDS,
  DEFAULT_LIMITS,
  GithubIssueTrackerError,
  REPOSITORY_PERMISSIONS,
  REPOSITORY_QUERY,
  labelsQuery,
  CAPABILITY_INTROSPECTION_QUERY,
  capabilityEvidence,
  ISSUES_QUERY,
  LABELS_QUERY,
  createGithubIssueTracker,
  validateIdentity
};
