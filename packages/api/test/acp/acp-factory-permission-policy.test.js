import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const permissionPolicy of [undefined, 'deny', 'auto_allow']) {
  test(`configured ACP projects the automatic permission policy: ${permissionPolicy ?? 'unspecified'}`, async (t) => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'acp-permission-policy-'));
    t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
    const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    t.after(() => {
      if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
    });
    const member = configuredAcpMemberForAdmission(t, {
      projectRoot,
      config: {
        id: 'permission-policy-fixture',
        clientId: 'acp',
        configurationSource: 'native_tool',
        defaultModel: '',
        mcpSupport: false,
        executionApproval: 'auto',
      },
      model: '',
      acpConfig: { permissionPolicy },
    });
    const responses = [];
    t.mock.method(AcpClient.prototype, 'initialize', async function () {
      this.child = { stdin: { writable: true, write: (line) => responses.push(JSON.parse(line)) } };
      const allow = { optionId: 'yes', kind: 'allow_once', name: 'Allow' };
      const reject = { optionId: 'no', kind: 'reject_once', name: 'Reject' };
      for (const options of [[allow, reject], [allow]]) {
        await this.handleAgentRequest({
          jsonrpc: '2.0',
          id: `permission-${options.length}`,
          method: 'session/request_permission',
          params: { sessionId: 'fixture-session', options },
        });
        await new Promise(setImmediate);
      }
      this.child = null;
      throw new Error('fixture stopped before OS launch');
    });
    const output = await Array.fromAsync(member.service.invoke('fixture', { workingDirectory: projectRoot }));
    assert.match(output.find(({ type }) => type === 'error')?.error ?? '', /fixture stopped before OS launch/);
    assert.deepEqual(
      responses.map(({ result }) => result.outcome),
      permissionPolicy === 'deny'
        ? [{ outcome: 'selected', optionId: 'no' }, { outcome: 'cancelled' }]
        : [
            { outcome: 'selected', optionId: 'yes' },
            { outcome: 'selected', optionId: 'yes' },
          ],
    );
  });
}
