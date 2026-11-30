import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForRendererDocument } from '../desktop-acceptance/renderer-document.mjs';
import { revealOriginalMessage } from './renderer-view.mjs';
import { probeResourceClicks } from './resource-click.mjs';
import { probeUploadedImage } from './uploaded-image.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_OS, 'Windows');
const [phase, label] = process.argv.slice(2);
assert.ok(['seed', 'read'].includes(phase));
assert.match(label, /^[a-z-]+$/);
const root = process.env.CANDIDATE_ROOT;
const evidence = path.join(root, 'evidence');
const scenario = JSON.parse(fs.readFileSync(path.join(root, 'scenario.json'), 'utf8').replace(/^\uFEFF/, ''));
const api = 'http://localhost:3004';
const web = 'http://localhost:3003';
const debug = 'http://127.0.0.1:35451';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let target;
for (let n = 0; n < 180; n++) {
  try {
    const targets = await (await fetch(debug + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
    target = targets.find(t => t.type === 'page' && t.url.startsWith(web));
    if (target) break;
  } catch {}
  await delay(1000);
}
assert.ok(target, 'No installed Electron renderer');
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('CDP timeout')), 15000);
  socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
let sequence = 0;
const network = [];
const responses = [];
const failures = [];
const rendererErrors = [];
const ownedRequests = new Map();
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.exceptionThrown') {
    rendererErrors.push({ text: message.params.exceptionDetails.text, line: message.params.exceptionDetails.lineNumber });
  } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    rendererErrors.push({ consoleError: message.params.args.filter(a => a.type === 'string')
      .map(a => String(a.value).replace(/(?:token|secret|password|authorization|cookie)[=:].*/gi, '[redacted]')).join(' ').slice(0,1000) });
  } else if (message.method === 'Network.requestWillBeSent') {
    const url = message.params.request.url;
    if (url.startsWith(api) || url.startsWith(web)) {
      ownedRequests.set(message.params.requestId, { method: message.params.request.method, type: message.params.type });
      network.push({ url, method: message.params.request.method, type: message.params.type });
    }
  } else if (message.method === 'Network.responseReceived' && ownedRequests.has(message.params.requestId)) {
    responses.push({ requestId: message.params.requestId, url: message.params.response.url,
      method: ownedRequests.get(message.params.requestId).method, status: message.params.response.status, complete: false });
  } else if (message.method === 'Network.loadingFinished') {
    const response = responses.findLast(r => r.requestId === message.params.requestId);
    if (response) response.complete = true;
  } else if (message.method === 'Network.loadingFailed' && ownedRequests.has(message.params.requestId)) {
    failures.push(message.params);
  }
});
function call(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.removeEventListener('message', receive); reject(new Error(method + ' timed out')); }, 45000);
    function receive(event) {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer); socket.removeEventListener('message', receive);
      if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const v = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  assert.ok(!v.exceptionDetails, JSON.stringify(v.exceptionDetails));
  return v.result.value;
}
async function request(route, body) {
  return evaluate('(async()=>{const s=await fetch(' + JSON.stringify(api + '/api/session') +
    ',{credentials:"include"});if(!s.ok)throw new Error("session "+s.status);const q=await s.json();' +
    'const o={credentials:"include",headers:{}};if(' + JSON.stringify(body !== undefined) +
    '){o.method="POST";o.headers["content-type"]="application/json";o.headers["x-csrf-token"]=q.csrfToken;' +
    'o.body=JSON.stringify(' + JSON.stringify(body ?? null) + ');}const r=await fetch(' +
    JSON.stringify(api + route) + ',o);return {status:r.status,body:await r.json()};})()');
}
const expectedPath = path.join(root, 'expected.json');
let expected;
try {
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Network.setCacheDisabled', { cacheDisabled: true });
  const document = await waitForRendererDocument({
    read: () => evaluate('({origin:location.origin,readyState:document.readyState,hasBody:!!document.body})'),
    origin: web,
  });
  fs.writeFileSync(path.join(evidence, label + '-document.json'), JSON.stringify(document, null, 2));
  if (phase === 'seed') {
    const link = await request('/api/workspace/linked-roots', { name: 'pr2065-fixture', path: scenario.workspace });
    assert.equal(link.status, 200, JSON.stringify(link));
    assert.equal(typeof link.body.linked.id, 'string');
    const imageUrl = '/api/workspace/file/raw?worktreeId=' + encodeURIComponent(link.body.linked.id) + '&path=original-picture.png';
    const thread = await request('/api/threads', { title: 'Windows legacy migration fixture', preferredCats: [], pinned: true, projectPath: scenario.workspace });
    assert.ok([200, 201].includes(thread.status), JSON.stringify(thread));
    const threadId = thread.body.id;
    assert.equal(typeof threadId, 'string');
    const nonce = 'old-library-' + randomUUID();
    const content = nonce + ' [Original workspace image](file:original-picture.png)';
    const document = fs.readFileSync(path.join(scenario.workspace, 'original-upload.txt'));
    const picture = fs.readFileSync(path.join(scenario.workspace, 'original-picture.png'));
    const accepted = await evaluate('(async()=>{const s=await fetch(' + JSON.stringify(api + '/api/session') +
      ',{credentials:"include"});const q=await s.json();const f=new FormData();f.append("threadId",' +
      JSON.stringify(threadId) + ');f.append("content",' + JSON.stringify(content) +
      ');f.append("picture",new Blob([Uint8Array.from(' + JSON.stringify([...picture]) +
      ')],{type:"image/png"}),"original-uploaded-picture.png");f.append("file",new Blob([Uint8Array.from(' + JSON.stringify([...document]) +
      ')],{type:"text/plain"}),"old-upload.txt");const r=await fetch(' + JSON.stringify(api + '/api/messages') +
      ',{method:"POST",credentials:"include",headers:{"x-csrf-token":q.csrfToken},body:f});' +
      'return {status:r.status,body:await r.json()};})()');
    assert.ok([200, 202].includes(accepted.status), JSON.stringify(accepted));
    let message;
    for (let n = 0; n < 60; n++) {
      const history = await request('/api/messages?threadId=' + encodeURIComponent(threadId) + '&limit=50');
      assert.equal(history.status, 200);
      message = history.body.messages.find(m => m.content?.includes(nonce));
      if (message) break;
      await delay(500);
    }
    assert.ok(message, 'Old package did not persist its user message');
    const upload = message.contentBlocks?.find(b => b.type === 'file');
    const uploadedPicture = message.contentBlocks?.find(b => b.type === 'image');
    assert.ok(uploadedPicture?.url?.startsWith('/uploads/'), 'Old package did not persist the uploaded image');
    assert.ok(upload?.url?.startsWith('/uploads/'), 'Old package did not persist the actual upload URL');
    expected = { threadId, messageId: message.id, nonce, imageUrl, uploadUrl: upload.url,
      pictureSha256: sha(fs.readFileSync(path.join(scenario.workspace, 'original-picture.png'))),
      uploadedImageUrl: uploadedPicture.url, uploadedImageSha256: sha(picture),
      uploadSha256: sha(document), writerVersion: scenario.writerVersion,
      oldPackageGeneratedMessage: scenario.writerVersion === '0.14.1' };
    fs.writeFileSync(expectedPath, JSON.stringify(expected, null, 2));
  } else expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));

  // Read original references first, before the verifier opens any workspace panel/discovery route.
  const history = await request('/api/messages?threadId=' + encodeURIComponent(expected.threadId) + '&limit=50');
  assert.equal(history.status, 200, JSON.stringify(history));
  const stored = history.body.messages.find(m => m.id === expected.messageId);
  assert.ok(stored?.content?.includes(expected.nonce), 'Original message is missing');
  const reads = [];
  for (const [kind, route, hash] of [
    ['workspace-image', expected.imageUrl, expected.pictureSha256],
    ['uploaded-document', expected.uploadUrl, expected.uploadSha256],
    ['uploaded-image', expected.uploadedImageUrl, expected.uploadedImageSha256],
  ]) {
    const response = await evaluate('(async()=>{const r=await fetch(' + JSON.stringify(api + route) +
      ',{credentials:"include"});return {status:r.status,bytes:Array.from(new Uint8Array(await r.arrayBuffer()))};})()');
    const digest = sha(Buffer.from(response.bytes));
    reads.push({ kind, originalUrl: route, status: response.status, sha256: digest, matchesOriginal: digest === hash });
  }
  fs.writeFileSync(path.join(evidence, label + '-resource-reads.json'), JSON.stringify(reads, null, 2));
  assert.ok(reads.every(r => r.status === 200 && r.matchesOriginal), JSON.stringify(reads));
  if (scenario.forbidden) {
    const other = scenario.forbidden;
    const thread = await request('/api/threads/' + encodeURIComponent(other.threadId));
    const uploadStatus = await evaluate('(async()=>{const r=await fetch(' + JSON.stringify(api + other.uploadUrl) + ',{credentials:"include"});return r.status;})()');
    const isolation = { otherThreadId: other.threadId, threadStatus: thread.status, uploadStatus,
      otherMessageReturned: JSON.stringify(thread.body).includes(other.nonce) };
    fs.writeFileSync(path.join(evidence, label + '-cross-account.json'), JSON.stringify(isolation, null, 2));
    assert.ok([403,404].includes(thread.status) && [403,404].includes(uploadStatus) && !isolation.otherMessageReturned, JSON.stringify(isolation));
  }
  const sqlite=await request('/api/evidence/status');
  fs.writeFileSync(path.join(evidence,label+'-sqlite-status.json'),JSON.stringify(sqlite,null,2));
  assert.equal(sqlite.status,200); assert.equal(sqlite.body.backend,'sqlite'); assert.equal(sqlite.body.healthy,true);
  await call('Page.navigate', { url: web + '/thread/' + encodeURIComponent(expected.threadId) });
  await waitForRendererDocument({
    read: () => evaluate('({origin:location.origin,readyState:document.readyState,hasBody:!!document.body})'),
    origin: web,
  });
  const visibility = await revealOriginalMessage(call, evaluate, expected.nonce);
  const visible = !!visibility?.visible;
  const inViewport = visible || !!visibility?.textInViewport;
  fs.writeFileSync(path.join(evidence, label + '-visibility.json'), JSON.stringify(visibility, null, 2));
  const screenshot = await call('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidence, label + '.png'), Buffer.from(screenshot.data, 'base64'));
  assert.ok(inViewport, 'The original message text did not enter the viewport');
  const uploadedPicture = await probeUploadedImage({call,evaluate,expected,evidence,label});
  assert.ok(uploadedPicture?.before?.displayed, 'The original uploaded picture did not render');
  const clicks = ['legacy', 'attached-cold', 'rollback', 'fresh-cold', 'old-a', 'new-a'].includes(label)
    ? await probeResourceClicks({ call, evaluate, expected, responses, evidence, label }) : [];
  fs.writeFileSync(path.join(evidence, label + '-browser.json'), JSON.stringify({
    status: visible ? 'passed' : 'needs-visual-review', threadId: expected.threadId, originalMessageId: expected.messageId,
    originalMessageVisible: visible ? true : null, originalMessageInViewport: inViewport,
    visualReviewRequired: !visible, reads, browserCacheDisabled: true, verifierWorkspaceDiscoveryCalled: false,
    observedRendererRequests: network, source: 'real installed Electron renderer, regular browser session',
    actualResourceControlClick: clicks, uploadedPicture,
  }, null, 2));
  console.log(JSON.stringify({ label, threadId: expected.threadId, originalResources: true,
    originalMessageInViewport: inViewport, visualReviewRequired: !visible }));
} finally {
  fs.writeFileSync(path.join(evidence, label + '-network.json'), JSON.stringify({ requests: network, failures, rendererErrors }, null, 2));
  socket.close();
}
