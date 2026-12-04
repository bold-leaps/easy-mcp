'use strict';

// Bounded, read-only GitHub CLI discovery and issue enumeration for P15-B.
// Every command is fixed, shell-free, and incapable of creating or editing data.
const { execFile: defaultExecFile } = require('node:child_process');
const { canonicalReport, markerForReport } = require('./issue-reporting');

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

const REPOSITORY_QUERY = [
  'query($owner:String!,$name:String!){',
  'repository(owner:$owner,name:$name){',
  'id nameWithOwner hasIssuesEnabled viewerPermission',
  'issueTypes(first:100){nodes{id name}pageInfo{hasNextPage}}',
  '}',
  '}',
].join('');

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

function createGithubIssueTracker(options = {}) {
  const ghPath = typeof options.gh_path === 'string' && options.gh_path.length ? options.gh_path : 'gh';
  const execFileImpl = options.exec_file || defaultExecFile;
  const limits = mergeLimits(options.limits);
  const approved = options.identity ? validateIdentity(options.identity) : null;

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

  async function probe(input = approved) {
    const identity = validateIdentity(input);
    if (approved && JSON.stringify(identity) !== JSON.stringify(approved)) {
      fail('TRACKER_IDENTITY_OVERRIDE', 'Tracker identity overrides are not allowed');
    }
    const cliVersion = await version();
    const payload = extractGraphql(await runGh([
      'api', 'graphql', '--hostname', identity.host, '-f', `query=${REPOSITORY_QUERY}`,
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
      label_capability: 'unprobed_read_only',
      write_capability: 'read_only_adapter'
    };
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
      issue.identity_status = labelOnly ? 'label_collision' : issue.legacy_candidate ? 'legacy_unverified' : 'exact';
      return exact || labelOnly || plausibleLegacy;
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

  return Object.freeze({ enumerateCandidates, enumerateIssues, probe, version });
}

module.exports = {
  DEFAULT_LIMITS,
  GithubIssueTrackerError,
  REPOSITORY_QUERY,
  ISSUES_QUERY,
  createGithubIssueTracker,
  validateIdentity
};
