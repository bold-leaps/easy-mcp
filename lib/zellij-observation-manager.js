'use strict';

/**
 * Owns bounded, current render observations for approved Zellij panes.
 *
 * The manager is deliberately observation-only. It does not authorize panes,
 * classify clients, or perform terminal effects. Callers provide the binding
 * and exact acceptance predicate for each delivery attempt.
 */

const DEFAULT_INITIAL_TIMEOUT_MS = 1500;
const DEFAULT_WAIT_TIMEOUT_MS = 2500;
const MAX_RECORDS_PER_PANE = 32;
const MAX_PANES = 64;

/**
 * Return the local monotonic clock in milliseconds.
 *
 * @returns {number} Monotonic time in milliseconds.
 */
function monotonicNow() {
  return Number(process.hrtime.bigint()) / 1e6;
}

/**
 * Convert a numeric pane ID to Zellij's terminal pane token.
 *
 * @param {number} paneId Zellij pane ID.
 * @returns {string} Structured subscription pane token.
 */
function paneToken(paneId) {
  return `terminal_${String(paneId)}`;
}

/**
 * Extract a validated viewport from a structured render event.
 *
 * @param {Object} value Structured Zellij event value.
 * @returns {string|null} Newline-joined viewport or null when malformed.
 */
function viewportRows(value, geometry) {
  if (!Array.isArray(value?.viewport) || value.viewport.some(row => typeof row !== 'string')) return null;
  if (!geometry || !Number.isInteger(geometry.rows) || geometry.rows < 1 ||
      !Number.isInteger(geometry.columns) || geometry.columns < 1) return null;
  if (value.viewport.length < geometry.rows) return null;
  const cursor = geometry.cursor;
  if (!Array.isArray(cursor) || cursor.length !== 2 ||
      !Number.isInteger(cursor[0]) || !Number.isInteger(cursor[1]) ||
      cursor[0] < 0 || cursor[0] >= geometry.columns ||
      cursor[1] < 0 || cursor[1] >= geometry.rows) return null;
  // Zellij structured rows are ordered top-to-bottom. On Windows the stream
  // may append obsolete rows after the visible viewport; never classify them.
  return value.viewport.slice(0, geometry.rows);
}

function viewportText(value, geometry = null) {
  const rows = geometry ? viewportRows(value, geometry) : null;
  if (!rows) return null;
  return rows.join('\n');
}

/**
 * Estimate terminal cell width conservatively for common Unicode ranges.
 *
 * @param {string} text Rendered terminal row.
 * @returns {number} Estimated terminal cell width.
 */
function displayWidth(text) {
  return Array.from(String(text || '')).reduce((width, character) => {
    const code = character.codePointAt(0);
    if (code >= 0x300 && code <= 0x36f) return width;
    if ((code >= 0x1100 && code <= 0x115f) ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0x1f300 && code <= 0x1faff)) return width + 2;
    return width + 1;
  }, 0);
}

/**
 * Identify rows that must remain separate from a physical continuation.
 *
 * @param {string} row Rendered terminal row.
 * @returns {boolean} Whether the row is a structural interface row.
 */
function isStructuralRow(row) {
  return /^(?:[›❯>]|GPT-|Goal achieved|Worked for )/i.test(row.trim());
}

function renderMergedCodexViewport(rows, columns, instruction) {
  if (!Number.isInteger(columns) || columns < 1) return null;
  const markerPattern = /^(Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2})›\s+(\S.*)$/i;
  const markerIndex = rows.findLastIndex(row => markerPattern.test(row.trim()));
  const footerPattern = /(?:^|\s{2,})(GPT-[A-Za-z0-9._/-]{1,80})/i;
  const footerIndex = rows.findIndex((row, index) => index > markerIndex && footerPattern.test(row));
  if (markerIndex < 0 || footerIndex <= markerIndex) return null;
  const footerMatch = footerPattern.exec(rows[footerIndex]);
  const end = rows.slice(footerIndex).findIndex(row => !row.trim());
  const footerEnd = end < 0 ? rows.length - 1 : footerIndex + end - 1;
  if (footerEnd < footerIndex || rows.slice(markerIndex, footerIndex).some(row => !row.trim())) return null;
  if (rows.slice(footerEnd + 1).some(row => row.trim())) return null;
  const footerStart = footerMatch.index + footerMatch[0].indexOf(footerMatch[1]);
  const footerRows = [rows[footerIndex].slice(footerStart), ...rows.slice(footerIndex + 1, footerEnd + 1)];
  // A full physical row may split a footer token (e.g. 'shor'/'tcuts').
  // Preserve its actual trailing cells and join only measured wraps; shorter
  // rows retain a separator. The resulting footer must still satisfy the
  // existing strict structural and unsafe-state predicates below.
  let footer = footerRows[0];
  for (let index = 1; index < footerRows.length; index += 1) {
    const previous = index === 1 ? rows[footerIndex] : footerRows[index - 1];
    footer += (displayWidth(previous) >= columns ? '' : ' ') + footerRows[index];
  }
  footer = footer.trim();
  if ((footer.match(/GPT-/gi) || []).length !== 1) return null;
  if (!/(?:~\/|\/)[^·\n]{1,200}\s+·\s+[^·\n]{1,200}\s+(?:←\s+for agents\s+·\s+\?\s+for shortcuts|for shortcuts)/i.test(footer)) return null;
  if (/(?:select a model|background terminal|\bworking\b|unknown notification|[›❯>])/i.test(footer)) return null;
  const marker = markerPattern.exec(rows[markerIndex].trim());
  const contentRows = [marker[2], ...rows.slice(markerIndex + 1, footerIndex)];
  const footerContent = rows[footerIndex].slice(0, footerMatch.index).trim();
  if (footerContent) contentRows.push(footerContent);
  const physical = contentRows;
  let candidates = [physical[0].trim()];
  for (let index = 1; index < physical.length; index += 1) {
    const row = physical[index].trim();
    if (!row || /[›❯>]/.test(row)) return null;
    const previous = index === 1 ? rows[markerIndex] : physical[index - 1];
    const separator = displayWidth(previous) >= columns
      ? ['', ' '] : [' '];
    candidates = candidates.flatMap(candidate => separator.map(value =>
      `${candidate}${value}${row}`)).slice(0, 64);
  }
  const matches = candidates.filter(candidate => candidate === instruction);
  if (matches.length !== 1) return null;
  const rendered = [...rows];
  rendered.splice(markerIndex, footerEnd - markerIndex + 1,
    `${marker[1]}› ${matches[0]}  ${footer}`);
  return { text: rendered.join('\n'), ambiguous: false };
}

/**
 * Render viewport rows only when the expected instruction proves a wrap.
 *
 * @param {string[]} rows Structured viewport rows.
 * @param {number|null} columns Reported pane content width.
 * @param {string} instruction Expected exact instruction text.
 * @returns {{text: string, ambiguous: boolean}} Render and proof state.
 */
function renderViewportForInstruction(rows, columns, instruction) {
  if (!Number.isInteger(columns) || columns < 1) {
    return { text: rows.join('\n'), ambiguous: true };
  }
  const expected = String(instruction || '');
  const merged = renderMergedCodexViewport(rows, columns, expected);
  if (merged) return merged;
  const markerIndex = rows.findLastIndex(row => /^\s*›\s+\S/.test(row));
  const footerIndex = rows.findIndex((row, index) => index > markerIndex &&
    /^(?:GPT-|Goal achieved)/i.test(row.trim()));
  if (markerIndex < 0 || footerIndex <= markerIndex) {
    return { text: rows.join('\n'), ambiguous: true };
  }
  const physical = rows.slice(markerIndex, footerIndex);
  let candidates = [physical[0].trim().replace(/^›\s+/, '')];
  for (let index = 1; index < physical.length; index += 1) {
    const row = physical[index].trim();
    const previousWidth = displayWidth(physical[index - 1]);
    const choices = previousWidth >= columns && !isStructuralRow(row)
      ? ['', ' ']
      : [' '];
    candidates = candidates.flatMap(candidate => choices.map(separator =>
      `${candidate}${separator}${row}`
    )).slice(0, 64);
  }
  const matches = candidates.filter(candidate => candidate === expected);
  if (matches.length !== 1) {
    return { text: rows.join('\n'), ambiguous: true };
  }
  const rendered = [...rows];
  rendered.splice(markerIndex, physical.length, `› ${matches[0]}`);
  return { text: rendered.join('\n'), ambiguous: false };
}

class ZellijObservationManager {
  /**
   * Create a persistent observation manager.
   *
   * @param {Object} options Manager options.
   * @param {Function} options.createObserver Creates a stream observer.
   * @param {Function} [options.now] Monotonic clock in milliseconds.
   * @param {number} [options.maxPanes] Maximum retained pane streams.
   * @param {Function} options.getPaneMetadata Fresh pane geometry and binding.
   * @throws {TypeError} If no observer factory is provided.
   */
  constructor({ createObserver, getPaneMetadata, now = monotonicNow, maxPanes = MAX_PANES }) {
    if (typeof createObserver !== 'function') {
      throw new TypeError('createObserver is required');
    }
    this.createObserver = createObserver;
    this.getPaneMetadata = typeof getPaneMetadata === 'function' ? getPaneMetadata : null;
    this.now = now;
    this.maxPanes = maxPanes;
    this.entries = new Map();
  }

  /**
   * Start or reuse a stream and establish its current baseline.
   *
   * @param {number} paneId Zellij pane ID.
   * @param {string} binding Immutable caller-owned pane binding.
   * @param {number} [timeoutMs] Initial observation deadline.
   * @returns {Promise<Object|null>} Baseline record or null on timeout.
   */
  async establish(paneId, binding, timeoutMs = DEFAULT_INITIAL_TIMEOUT_MS) {
    const entry = this._entry(paneId, binding);
    if (!entry.started) this._start(entry);
    const current = entry.records.at(-1);
    if (current && entry.connected && current.initialized) return current;
    return this._waitFor(entry, timeoutMs, record =>
      record.connected && record.initialized
    );
  }

  /**
   * Wait for a changed render after a delivery effect began.
   *
   * @param {number} paneId Zellij pane ID.
   * @param {Object} baseline Pre-effect record.
   * @param {number} effectStartedAt Monotonic effect start time.
   * @param {number} [timeoutMs] Post-effect observation deadline.
   * @returns {Promise<Object>} Latest current observation after the effect.
   * @throws {Error} If the source is stale or no fresh record arrives.
   */
  async waitForFresh(
    paneId,
    baseline,
    effectStartedAt,
    timeoutMs = DEFAULT_WAIT_TIMEOUT_MS
  ) {
    const entry = this.entries.get(paneId);
    if (!entry || entry.binding !== baseline.binding) {
      throw new Error('observation binding changed');
    }
    const fresh = record => record.connected && record.initialized &&
      record.sequence > baseline.sequence &&
      record.observedAt >= effectStartedAt &&
      record.digest !== baseline.digest && record.epoch === baseline.epoch;
    const current = entry.connected && fresh(entry.latest)
      ? entry.latest : null;
    if (current) return current;
    return this._waitFor(entry, timeoutMs, fresh);
  }

  /**
   * Invalidate one pane stream and reject all future use of its old binding.
   *
   * @param {number} paneId Zellij pane ID.
   * @param {string} [reason] Diagnostic reason for invalidation.
   * @returns {void}
   */
  invalidate(paneId, reason = 'invalidated') {
    const entry = this.entries.get(paneId);
    if (!entry) return;
    entry.invalidated = reason;
    entry.observer.stop();
    this._finishWaiters(entry, new Error(`observation ${reason}`));
    this.entries.delete(paneId);
  }

  /**
   * Stop all streams and release all listeners.
   *
   * @returns {void}
   */
  close() {
    for (const paneId of this.entries.keys()) this.invalidate(paneId, 'closed');
  }

  _entry(paneId, binding) {
    const existing = this.entries.get(paneId);
    if (existing && existing.binding === binding) return existing;
    if (existing) this.invalidate(paneId, 'binding_changed');
    if (this.entries.size >= this.maxPanes) {
      const oldest = this.entries.keys().next().value;
      this.invalidate(oldest, 'capacity');
    }
    const observer = this.createObserver(paneId);
    const entry = {
      paneId,
      paneToken: paneToken(paneId),
      binding,
      observer,
      records: [],
      latest: null,
      waiters: new Set(),
      sequence: 0,
      epoch: null,
      digest: null,
      connected: false,
      initialized: false,
      started: false,
      invalidated: null
    };
    this.entries.set(paneId, entry);
    observer.on('observation', event => this._observe(entry, event));
    observer.on('close', event => this._close(entry, event));
    observer.on('error', event => this._error(entry, event));
    return entry;
  }

  _start(entry) {
    entry.started = true;
    entry.connected = true;
    entry.observer.start();
  }

  _observe(entry, event) {
    const value = event?.value;
    if (!value || value.pane_id !== entry.paneToken) return;
    const metadata = this.getPaneMetadata?.(entry.paneId);
    if (this.getPaneMetadata && (!metadata || metadata.paneId !== entry.paneId ||
        (metadata.binding && metadata.binding !== entry.binding))) return;
    const rows = metadata ? viewportRows(value, metadata) :
      (Array.isArray(value.viewport) && value.viewport.every(row => typeof row === 'string')
        ? value.viewport : null);
    const text = rows ? rows.join('\n') : null;
    if (text === null || rows.length === 0) return;
    if (!Number.isInteger(event.epoch)) return;
    if (entry.epoch !== null && event.epoch !== entry.epoch) {
      entry.connected = false;
      entry.initialized = false;
      entry.records = [];
      entry.latest = null;
      this._finishWaiters(entry, new Error('observation source reconnected'));
      entry.epoch = null;
      if (value.is_initial !== true) return;
    } else if (!entry.initialized && value.is_initial !== true) {
      return;
    }
    const digest = `${text.length}:${text}`;
    entry.sequence += 1;
    entry.epoch = event.epoch;
    entry.digest = digest;
    entry.connected = true;
    const record = {
      paneId: entry.paneId,
      binding: entry.binding,
      epoch: event.epoch,
      sequence: entry.sequence,
      observedAt: this.now(),
      digest,
      text,
      rows,
      ...(metadata ? { geometry: {
        rows: metadata.rows,
        columns: metadata.columns,
        cursor: [...metadata.cursor]
      } } : {}),
      initialized: true,
      connected: true,
    };
    entry.records.push(record);
    entry.latest = record;
    entry.initialized = true;
    if (entry.records.length > MAX_RECORDS_PER_PANE) entry.records.shift();
    this._notify(entry, record);
  }

  _close(entry, event) {
    if (entry.invalidated) return;
    entry.connected = false;
    entry.initialized = false;
    entry.records = [];
    entry.latest = null;
    entry.epoch = null;
    this._finishWaiters(entry, new Error('observation source disconnected'));
  }

  _error(entry) {
    if (entry.invalidated) return;
    entry.connected = false;
    entry.initialized = false;
    entry.records = [];
    entry.latest = null;
    entry.epoch = null;
    this._finishWaiters(entry, new Error('observation source failed'));
  }

  _waitFor(entry, timeoutMs, predicate) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject };
      const timer = setTimeout(() => {
        entry.waiters.delete(waiter);
        reject(new Error('observation deadline exceeded'));
      }, timeoutMs);
      waiter.timer = timer;
      entry.waiters.add(waiter);
    });
  }

  _notify(entry, record) {
    for (const waiter of [...entry.waiters]) {
      if (waiter.scheduled || !waiter.predicate(record)) continue;
      waiter.scheduled = true;
      queueMicrotask(() => {
        waiter.scheduled = false;
        const latest = entry.latest;
        if (!entry.waiters.has(waiter) || !latest ||
            !waiter.predicate(latest)) return;
        clearTimeout(waiter.timer);
        entry.waiters.delete(waiter);
        waiter.resolve(latest);
      });
    }
  }

  _finishWaiters(entry, error) {
    for (const waiter of [...entry.waiters]) {
      clearTimeout(waiter.timer);
      entry.waiters.delete(waiter);
      waiter.reject(error);
    }
  }
}

module.exports = {
  DEFAULT_INITIAL_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_RECORDS_PER_PANE,
  ZellijObservationManager,
  monotonicNow,
  renderViewportForInstruction,
  viewportRows,
  viewportText
};
