// Shared fixtures for the one-shot media review tests (scripts/lib/look-at-media.mjs).
import assert from 'node:assert/strict';
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookAtMedia } from '../../../../scripts/lib/look-at-media.mjs';
import { googleCloudMediaBucketPolicy } from '../../dist/domains/services/openai-platform/request-contract.js';

export const PROJECT = 'household-proj-1';
export const BUCKET = `${PROJECT}-cat-cafe-media`;
// The one approved configuration, from the platform contract that enforces it.
export const POLICY = googleCloudMediaBucketPolicy(PROJECT);
export const DAY = 24 * 3600 * 1000;
export const MiB = 1024 * 1024;

/** In-memory Cloud Storage + Vertex behind the same `send` contract the CLI builds on the platform path. */
export function cloud({ bucket = POLICY, heard = ['VIDEO', 'TEXT'] } = {}) {
  const clock = { now: Date.parse('2026-11-25T00:00:00Z') };
  const state = { bucket, objects: new Map(), sent: [], uploads: [], asks: [] };
  const reply = (httpStatus, json) => ({
    status: httpStatus < 400 ? 'completed' : 'http_error',
    httpStatus,
    json,
    callId: `call-${state.sent.length}`,
  });
  const missing = (message) => reply(404, { error: { message } });
  const answer = () => ({
    candidates: [
      { content: { parts: [{ text: 'thinking...', thought: true }, { text: 'Two frames flicker at 0:03.' }] } },
    ],
    usageMetadata: {
      totalTokenCount: 4242,
      promptTokensDetails: heard.map((modality) => ({ modality, tokenCount: 100 })),
    },
  });
  const routes = [
    [
      (url) => url.pathname === `/storage/v1/b/${BUCKET}`,
      () => (state.bucket ? reply(200, state.bucket) : missing('Not Found')),
    ],
    [
      (url) => url.pathname === '/storage/v1/b',
      (url, request) => {
        assert.equal(url.searchParams.get('project'), PROJECT);
        state.bucket = request.body;
        return reply(200, request.body);
      },
    ],
    [
      (url) => /^\/storage\/v1\/b\/[^/]+\/o\/.+$/u.test(url.pathname),
      (url) => {
        const object = url.pathname.split('/').at(-1);
        return state.objects.has(object) ? reply(200, state.objects.get(object)) : missing('No such object');
      },
    ],
    [
      (url) => url.pathname.startsWith('/upload/'),
      (url, request, options) => {
        const name = url.searchParams.get('name');
        state.uploads.push({ name, request, options });
        if (url.searchParams.get('ifGenerationMatch') === '0' && state.objects.has(name)) return reply(412, {});
        state.objects.set(name, { name, timeCreated: new Date(clock.now).toISOString() });
        return reply(200, state.objects.get(name));
      },
    ],
    [
      (url) => url.pathname.endsWith(':generateContent'),
      (_url, request) => {
        state.asks.push(request);
        return reply(200, answer());
      },
    ],
  ];
  const send = async (request, options = {}) => {
    state.sent.push({ request, options });
    const url = new URL(request.path, 'https://example.invalid');
    const route = routes.find(([matches]) => matches(url));
    if (!route) throw new Error(`unexpected ${request.method} ${request.path}`);
    return route[1](url, request, options);
  };
  return { state, send, clock };
}

export function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'look-at-media-'));
  const file = (name, bytes = 2048, fill = 7) => {
    const path = join(dir, name);
    writeFileSync(path, Buffer.alloc(bytes, fill));
    return path;
  };
  const sparse = (name, bytes) => {
    const path = join(dir, name);
    const fd = openSync(path, 'w');
    ftruncateSync(fd, bytes);
    closeSync(fd);
    return path;
  };
  return { dir, file, sparse, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

export const silent = {
  hasAudio: async () => false,
  extractAudio: async () => assert.fail('no sound track to extract'),
};

export const ask = (c, f, extra) =>
  lookAtMedia({
    send: c.send,
    projectId: PROJECT,
    bucket: BUCKET,
    policy: POLICY,
    now: () => c.clock.now,
    workDir: f.dir,
    model: 'gemini-4-hydrogen-high',
    question: 'Any visual defects?',
    ...silent,
    ...extra,
  });
