'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchCompletionPage } = require('../integrations/browser/src/core');
const fixture = require('../integrations/browser/contract-v1.json');
const LIMIT = 1024 * 1024;
const config = { origin: 'https://mcp.example.test', token: 'fixture-only' };

test('observer feed decodes split UTF-8 bytes and preserves validated data', async () => {
  const expected = { ...fixture, events: [{ ...fixture.events[0], agent_label: 'Équipe' }] };
  const encoded = new TextEncoder().encode(JSON.stringify(expected));
  const split = encoded.indexOf(0xc3) + 1;
  assert.ok(split > 0);
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoded.slice(0, split));
      controller.enqueue(encoded.slice(split));
      controller.close();
    }
  }));
  const result = await fetchCompletionPage({ ...config, fetchImpl: async () => response });
  assert.equal(result.events[0].agent_label, 'Équipe');
});

test('observer feed rejects an announced oversized body without consuming it', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    cancel() { cancelled = true; }
  }), { headers: { 'Content-Length': String(LIMIT + 1) } });
  await assert.rejects(fetchCompletionPage({ ...config, fetchImpl: async () => response }), /exceeds 1 MiB/);
  assert.equal(cancelled, true);
});

test('observer feed cancels a chunked body immediately when the cap is crossed', async () => {
  let cancelled = false;
  let pulls = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(256 * 1024));
    },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 }));
  await assert.rejects(fetchCompletionPage({ ...config, fetchImpl: async () => response }), /exceeds 1 MiB/);
  assert.equal(cancelled, true);
  assert.equal(pulls, 5);
});

test('observer feed rejects invalid UTF-8 and cancels the unread stream', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.from([0xff])); },
    cancel() { cancelled = true; }
  }));
  await assert.rejects(fetchCompletionPage({ ...config, fetchImpl: async () => response }), /UTF-8|encoded data/i);
  assert.equal(cancelled, true);
});

test('observer feed rejects a dishonest announced length by measuring actual bytes', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(LIMIT + 1)); },
    cancel() { cancelled = true; }
  }), { headers: { 'Content-Length': '1' } });
  await assert.rejects(fetchCompletionPage({ ...config, fetchImpl: async () => response }), /exceeds 1 MiB/);
  assert.equal(cancelled, true);
});
