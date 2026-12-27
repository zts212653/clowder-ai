import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildHandshakeInitBundle,
  buildHostStateFromPaired,
  formatRelayHandshakeError,
  type ClientVoucher,
  type LiveSession,
  type RelayHostState,
} from "../src/lib/relayClientHelpers.ts";
import {
  fetchClientVoucherFromPeers,
  mergeMobileDiscoveredOwnedNodes,
  performHandshakeWithVoucherFallback,
  type OwnedNodesSnapshot,
} from "../src/lib/relayLanTunnel.ts";

function makeHost(id: string, name: string, extra: Partial<RelayHostState> = {}): RelayHostState {
  return {
    ...buildHostStateFromPaired({
      deviceId: id,
      deviceName: name,
      relayUrl: "https://relay.example.com",
      signPubB64: `pub_${id}`,
      fingerprint: `FP-${id}`,
      pairedAt: "2026-12-28T00:00:00Z",
    }),
    online: true,
    statusKnown: true,
    ...extra,
  };
}

describe("mobile owned-device discovery and voucher fallback", () => {
  it("additively merges peer owned nodes without removing hosts learned from other peers", async () => {
    const hosts = new Map<string, RelayHostState>([
      ["mac-mini", makeHost("mac-mini", "MacMini", { token: "tok1" })],
      ["win-box", makeHost("win-box", "WinBox", { ownedNode: true })],
    ]);
    const snap: OwnedNodesSnapshot = {
      localDeviceId: "mac-mini",
      localDeviceName: "MacMini",
      fingerprint: "FP-MINI",
      effectivePort: 18991,
      detectedLan: [],
      lanListening: true,
      relayUrl: "https://relay.example.com",
      relayConnected: true,
      nodes: [
        {
          deviceId: "mac-air",
          fingerprint: "FP-AIR",
          signPub: "pub_mac_air",
          name: "MacBook Air",
          lanAddrs: ["192.168.3.90:18991"],
          manualLanAddrs: [],
          addedAt: "2026-12-27T00:00:00Z",
          status: "lan",
        },
      ],
    };

    const changed = await mergeMobileDiscoveredOwnedNodes(hosts, hosts.get("mac-mini")!, snap);
    assert.equal(changed, true);
    assert.equal(hosts.has("win-box"), true, "must not delete unrelated paired hosts");
    const air = hosts.get("mac-air");
    assert.ok(air);
    assert.equal(air.deviceName, "MacBook Air");
    assert.equal(air.vouchedByHostId, "mac-mini");
    assert.equal(air.token, "tok1");
    assert.deepEqual(air.lanAddrs, ["192.168.3.90:18991"]);
  });

  it("includes voucher inside hs_init payload when provided", async () => {
    const voucher: ClientVoucher = {
      issuerDeviceId: "mac-mini",
      targetDeviceId: "mac-air",
      clientId: "phone-1",
      clientSignPub: "phone-pub",
      issuedAt: 1000,
      expiresAt: 1300,
      sig: "sig123",
    };
    const bundle = await buildHandshakeInitBundle(
      async () => ({ clientId: "phone-1", clientSignPub: "phone-pub", sig: "hs-sig" }),
      "mac-air",
      undefined,
      { clientKind: "mobile", voucher },
    );
    assert.deepEqual(bundle.payload.voucher, voucher);
  });

  it("fetches voucher from vouchedByHostId first and retries handshake on client not paired", async () => {
    const voucher: ClientVoucher = {
      issuerDeviceId: "mac-mini",
      targetDeviceId: "mac-air",
      clientId: "phone-1",
      clientSignPub: "phone-pub",
      issuedAt: 1000,
      expiresAt: 1300,
      sig: "sig-ok",
    };
    const hosts = new Map<string, RelayHostState>([
      ["mac-mini", makeHost("mac-mini", "MacMini")],
      ["mac-air", makeHost("mac-air", "MacAir", { ownedNode: true, vouchedByHostId: "mac-mini" })],
    ]);
    const askedIssuers: string[] = [];
    const fetched = await fetchClientVoucherFromPeers({
      targetDeviceId: "mac-air",
      hosts,
      sessions: new Map(),
      request: async (path, init, devId) => {
        askedIssuers.push(`${devId}:${init.method}:${path}`);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: {},
          bytes: new Uint8Array(),
          text: () => JSON.stringify(voucher),
          json: <T>() => voucher as T,
        };
      },
    });
    assert.deepEqual(askedIssuers, ["mac-mini:POST:/api/v1/devices/mac-air/voucher"]);
    assert.deepEqual(fetched, voucher);

    const attempts: Array<ClientVoucher | undefined> = [];
    const fakeWs = { readyState: 1 } as unknown as WebSocket;
    const fakeSess = { deviceId: "mac-air", sessionId: "s1" } as unknown as LiveSession;
    const sess = await performHandshakeWithVoucherFallback({
      ws: fakeWs,
      host: hosts.get("mac-air")!,
      relayShell: true,
      performHandshake: async (_ws, _host, v) => {
        attempts.push(v);
        if (!v) throw new Error(formatRelayHandshakeError("client not paired"));
        return fakeSess;
      },
      fetchVoucher: async () => voucher,
    });
    assert.equal(sess, fakeSess);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], undefined);
    assert.deepEqual(attempts[1], voucher);
  });
});
