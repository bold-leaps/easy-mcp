'use strict';

// Bounded, read-only GitHub CLI discovery and issue enumeration for P15-B.
// Every command is fixed, shell-free, and incapable of creating or editing data.
const { execFile: defaultExecFile } = require('node:child_process');
const { canonicalReport, markerForReport } = require('./issue-reporting');

const DEFAULT_LIMITS = Object.freeze({
  max_pages: 20,
  page_size: 50,
  timeout_ms: 15000,
  max_output_bytes: 2 * 1024 * 1024,
  max_issue_body_bytes: 16000,
  max_comments: 20
});

const REPOSITORY_QUERY = [
  'query($owner:String!,$name:String!){',
  'repository(owner:$owner,name:$name){',
  'id nameWithOwner hasIssuesEnabled viewerPermission',
  'issueTypes(first:100){nodes{id name}}',
  '}',
  '}',
].join('');

const ISSUES_QUERY = [
  'query($owner:String!,$name:String!,$cursor:String,$first:Int!){',
  'repository(owner:$owner,name:$name){',
  'issues(first:$first,after:$cursor,states:[OPEN,CLOSED],',
  'orderBy:{field:UPDATED_AT,direction:DESC}){',
  'pageInfo{hasNextPage endCursor}',
  'nodes{number url title body state issueType{name id}',
  'labels(first:50){nodes{name}}',
  'pullRequest{url}',
  'comments(first:20){nodes{body}}',
  '}',
  '}',
  '}'
].join('');

const SAFE_ENV_KEYS = new Set([
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'PATH', 'HOME', 'USER',
  'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'NODE_PATH'
]);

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
  return boundedText(String(value || '').replace(/[\r\n\t]+/g, ' '), 600)
    .replace(/(?:token|secret|password|authorization)\s*[:=]\S+/gi, '[redacted]');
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
      (typeof input.repository_id !== 'string' || !/^R_[A-Z0-9]+$/.test(input.repository_id))) {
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
  for (const key of ['max_pages', 'page_size', 'timeout_ms', 'max_output_bytes', 'max_issue_body_bytes', 'max_comments']) {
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
  const labels = Array.isArray(issue.labels?.nodes) ? issue.labels.nodes
    .filter(item => typeof item?.name === 'string').map(item => item.name) : [];
  const comments = Array.isArray(issue.comments?.nodes) ? issue.comments.nodes
    .filter(item => typeof item?.body === 'string')
    .slice(0, limits.max_comments).map(item => boundedText(item.body, limits.max_issue_body_bytes)) : [];
  const body = boundedText(issue.body, limits.max_issue_body_bytes);
  const marker = issueMarkerData(body) || issueMarkerData(comments.join('\n'));
  return {
    number: Number.isInteger(issue.number) ? issue.number : null,
    url: typeof issue.url === 'string' ? issue.url : null,
    title: boundedText(issue.title, 240),
    body,
    state: issue.state === 'OPEN' ? 'open' : issue.state === 'CLOSED' ? 'closed' : 'unknown',
    native_type: typeof issue.issueType?.name === 'string' ? issue.issueType.name : null,
    native_type_id: typeof issue.issueType?.id === 'string' ? issue.issueType.id : null,
    labels,
    comments,
    markers: marker ? [marker.marker] : [],
    fingerprint: marker?.fingerprint || null,
    pull_request: Boolean(issue.pullRequest),
    repository_verified: true,
    repository_id: identity.repository_id,
    legacy_equivalent: false
  };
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
        resolve(parseOutput ? parseJson(output) : boundedText(output, 200));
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
    const identity = validateIdentity(input?.identity || approved);
    const maxPages = input?.limits?.max_pages || limits.max_pages;
    const pageSize = input?.limits?.page_size || limits.page_size;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > limits.max_pages ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > limits.page_size) {
      fail('INVALID_LIMITS', 'Enumeration limits exceed the adapter bounds');
    }
    const issues = [];
    let cursor = null;
    let pages = 0;
    while (pages < maxPages) {
      const variables = ['-F', `owner=${identity.owner}`, '-F', `name=${identity.repository}`, '-F', `first=${pageSize}`];
      if (cursor) variables.push('-F', `cursor=${cursor}`);
      const payload = extractGraphql(await runGh([
        'api', 'graphql', '--hostname', identity.host, '-f', `query=${ISSUES_QUERY}`,
        ...variables
      ]));
      const connection = payload.repository?.issues;
      if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo) {
        fail('MALFORMED_GH_RESPONSE', 'Issue connection is incomplete');
      }
      issues.push(...connection.nodes.map(issue => normalizeIssue(issue, identity, limits)));
      pages += 1;
      if (!connection.pageInfo.hasNextPage) {
        return { issues, pages, complete: true, reason: null, identity };
      }
      if (typeof connection.pageInfo.endCursor !== 'string' || !connection.pageInfo.endCursor) {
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
      if (issue.pull_request) return false;
      const exact = issue.fingerprint === canonical.fingerprint || issue.body.includes(marker) ||
        issue.comments.some(comment => comment.includes(marker));
      const legacy = issue.title.toLowerCase().includes(canonical.problem_key) &&
        (issue.body.includes(canonical.operation) || issue.comments.some(comment => comment.includes(canonical.operation)));
      issue.legacy_equivalent = !exact && legacy;
      return exact || legacy;
    });
    return {
      candidates,
      excluded_pull_requests: listed.issues.filter(issue => issue.pull_request).length,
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
