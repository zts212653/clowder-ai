import { describe, expect, it, vi } from 'vitest';
import { dispatchEditorBridgeRequest } from '../bridge-client';

const sessionToken = `editor_${'a'.repeat(40)}`;

function request(operation: string, payload: unknown, token = sessionToken) {
  return {
    v: 1,
    kind: 'cat-cafe-content-editor-request',
    sessionToken: token,
    requestId: 'renderer-1',
    operation,
    payload,
  };
}

describe('content editor bridge client', () => {
  it('loads bytes through the authenticated Host route and transfers an ArrayBuffer to the renderer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            value: {
              contentIdentity: 'content-opaque',
              fileName: 'proposal.docx',
              ownerRevision: 7,
              blobDigest: `sha256:${'b'.repeat(64)}`,
              mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              bytesBase64: 'UEsDBA==',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const result = await dispatchEditorBridgeRequest(request('content.load', {}), {
      expectedSessionToken: sessionToken,
      apiBase: 'http://localhost:3102',
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledWith('http://localhost:3102/api/collaborative-content/editor-bridge', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, sessionToken, operation: 'content.load', payload: {} }),
    });
    expect(result.response).toMatchObject({
      v: 1,
      kind: 'cat-cafe-content-editor-response',
      sessionToken,
      requestId: 'renderer-1',
      ok: true,
      value: { contentIdentity: 'content-opaque', ownerRevision: 7 },
    });
    const bytes = (result.response.value as { bytes: ArrayBuffer }).bytes;
    expect([...new Uint8Array(bytes)]).toEqual([80, 75, 3, 4]);
    expect(result.transfers).toEqual([bytes]);
  });

  it('encodes settlement bytes and preserves a typed owner conflict', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'owner_revision_conflict', message: 'Owner revision changed', actualOwnerRevision: 8 },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    );
    const bytes = new Uint8Array([1, 2, 3]).buffer;

    const result = await dispatchEditorBridgeRequest(
      request('content.settle', { expectedOwnerRevision: 7, operationId: 'save-8', bytes }),
      { expectedSessionToken: sessionToken, apiBase: '', fetchImpl },
    );

    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body as string)).toEqual({
      v: 1,
      sessionToken,
      operation: 'content.settle',
      payload: { expectedOwnerRevision: 7, operationId: 'save-8', bytesBase64: 'AQID' },
    });
    expect(result).toEqual({
      response: {
        v: 1,
        kind: 'cat-cafe-content-editor-response',
        sessionToken,
        requestId: 'renderer-1',
        ok: false,
        error: { code: 'owner_revision_conflict', message: 'Owner revision changed' },
      },
      transfers: [],
    });
  });

  it('reconnects and retries the same settlement without changing the renderer token', async () => {
    const sessionRef = `editor-session:${'a'.repeat(64)}`;
    const replacement = `editor_${'b'.repeat(40)}`;
    const failed = new Response(JSON.stringify({ ok: false, error: { code: 'authority_changed' } }), { status: 409 });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(new Response(JSON.stringify({ sessionRef, sessionToken: replacement })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: { ownerRevision: 8 } })));
    const result = await dispatchEditorBridgeRequest(
      request('content.settle', {
        expectedOwnerRevision: 7,
        operationId: 'save-8',
        bytes: new Uint8Array([1, 2, 3]).buffer,
      }),
      { expectedSessionToken: sessionToken, sessionRef, apiBase: '', fetchImpl },
    );

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.credentials])).toEqual([
      ['/api/collaborative-content/editor-bridge', 'include'],
      [`/api/collaborative-content/editor-sessions/${encodeURIComponent(sessionRef)}/resume`, 'include'],
      ['/api/collaborative-content/editor-bridge', 'include'],
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      recovery: { expectedOwnerRevision: 7, previousSessionToken: sessionToken },
    });
    const firstSave = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({ ...firstSave, sessionToken: replacement });
    expect(result.response).toMatchObject({ ok: true, sessionToken, value: { ownerRevision: 8 } });
  });

  it('retries a lost resume reply and coalesces requests while the same rotation is pending', async () => {
    const sessionRef = `editor-session:${'a'.repeat(64)}`;
    const replacement = `editor_${'b'.repeat(40)}`;
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'authority_changed' } }, { status: 409 }))
      .mockRejectedValueOnce(new Error('resume reply did not arrive'))
      .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'session_not_found' } }, { status: 404 }))
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      })
      .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'session_not_found' } }, { status: 404 }))
      .mockImplementation(() => Promise.resolve(Response.json({ ok: true, value: { ownerRevision: 8 } })));
    const hostSession = { token: sessionToken };
    const options = { expectedSessionToken: sessionToken, sessionRef, apiBase: '', fetchImpl };
    const save = () =>
      dispatchEditorBridgeRequest(
        request('content.settle', {
          expectedOwnerRevision: 7,
          operationId: 'save-8',
          bytes: new Uint8Array([1]).buffer,
        }),
        options,
        hostSession,
      );
    expect((await save()).response).toMatchObject({ ok: false, error: { code: 'host_bridge_failed' } });
    const first = save();
    await started.promise;
    const second = save();
    pending.resolve(Response.json({ sessionRef, sessionToken: replacement }));
    for (const result of await Promise.all([first, second])) {
      expect(result.response).toMatchObject({ ok: true, sessionToken, value: { ownerRevision: 8 } });
    }
    const resumes = fetchImpl.mock.calls.filter(([path]) => String(path).endsWith('/resume'));
    expect(resumes).toHaveLength(2);
    expect(resumes[0]?.[1]?.body).toBe(resumes[1]?.[1]?.body);
    expect(hostSession.token).toBe(replacement);
  });

  it('fails forged tokens and unknown operations closed without Host dispatch', async () => {
    const fetchImpl = vi.fn();
    const forged = await dispatchEditorBridgeRequest(request('content.load', {}, `editor_${'z'.repeat(40)}`), {
      expectedSessionToken: sessionToken,
      apiBase: '',
      fetchImpl,
    });
    const unknown = await dispatchEditorBridgeRequest(request('host.exec', {}), {
      expectedSessionToken: sessionToken,
      apiBase: '',
      fetchImpl,
    });

    expect(forged.response).toMatchObject({ ok: false, error: { code: 'bridge_session_mismatch' } });
    expect(unknown.response).toMatchObject({ ok: false, error: { code: 'bridge_method_denied' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
