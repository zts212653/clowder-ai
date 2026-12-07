import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createMicroduckControlOwnerPort,
  diagnoseMicroduckRestoreAttempt,
} from '../dist/infrastructure/capability-evolution/adapters/microduck-control-owner-port.js';
import { createMicroduckControlSlotOwner } from '../dist/infrastructure/capability-evolution/adapters/microduck-control-slot-owner.js';
import {
  createMicroduckApprovalResolver,
  createMicroduckProposalResolver,
} from '../dist/infrastructure/capability-evolution/adapters/microduck-governance-resolvers.js';
import { createMicroduckLocalOwnerBindings } from '../dist/infrastructure/capability-evolution/adapters/microduck-local-owner.js';
import { createMicroduckOwnerAdapter } from '../dist/infrastructure/capability-evolution/adapters/microduck-owner-adapter.js';
import {
  createMicroduckRuntimeAdapter,
  MicroduckOwnerRuntimeRegistration,
} from '../dist/infrastructure/capability-evolution/adapters/microduck-owner-runtime.js';
import { evalRepairProposalRef } from '../dist/infrastructure/harness-eval/eval-repair-outcome-refs.js';
import { supersedeEvalRepairApproval } from '../dist/infrastructure/harness-eval/eval-repair-supersession.js';
import {
  actionRef,
  caseId,
  dispatchRef,
  fixture as fixture_3,
  ownerAuthorizationRef,
  ownerRef as ownerRef_3,
  principal,
  ref,
  targetVersionRef,
} from './harness-eval/eval-repair-approval-fixtures.js';
import {
  controlOwnerFixture,
  controlWritebackInput,
  cycleRef,
  evaluationReceiptRef,
  controlOwnerFixture as fixture,
  objectRef,
  ownerRef,
  programRef,
  scope,
  controlWritebackInput as writebackInput,
} from './helpers/microduck-control-owner-fixture.js';

describe('microduck-control-owner-port', () => {
  describe('F311 Microduck control owner port', () => {
    it('keeps the durable slot untouched until exact permission and F246 approval both resolve', async (t) => {
      const { candidate, contract, owner, slotOwner, statePath } = await fixture(t);
      const current = await slotOwner.readCurrent();
      const blockedAdapter = createMicroduckOwnerAdapter({
        owner,
        credentialBoundary: {
          async authorize() {
            return { status: 'blocked', code: 'permission_missing' };
          },
        },
        approvalResolver: {
          async resolve() {
            throw new Error('permission must fail first');
          },
        },
        proposalResolver: {
          async resolve() {
            return { status: 'blocked', code: 'approval_missing' };
          },
        },
      });

      assert.deepEqual(
        await blockedAdapter.writeback(writebackInput(current, candidate, contract.verificationReceiptRef)),
        { status: 'blocked', code: 'permission_missing' },
      );
      assert.equal((await slotOwner.readCurrent()).targetVersionRef.version, current.targetVersionRef.version);
      await assert.rejects(stat(statePath), { code: 'ENOENT' });

      const approvedInput = writebackInput(current, candidate, contract.verificationReceiptRef, 'deploy-approved');
      const approvedAdapter = createMicroduckOwnerAdapter({
        owner,
        credentialBoundary: {
          async authorize(input) {
            return {
              status: 'authorized',
              permissionRef: input.permissionRef,
              targetVersionRef: input.targetVersionRef,
            };
          },
        },
        approvalResolver: {
          async resolve() {
            return {
              status: 'approved',
              approvalRef: approvedInput.approvalRef,
              proposalRef: approvedInput.proposalRef,
              programRef,
              cycleRef,
              interventionRef: objectRef,
              targetVersionRef: current.targetVersionRef,
            };
          },
        },
        proposalResolver: {
          async resolve() {
            return { status: 'blocked', code: 'approval_missing' };
          },
        },
      });
      const deployed = await approvedAdapter.writeback(approvedInput);
      assert.equal(deployed.status, 'deployed');
      assert.equal(deployed.deployedVersionRef.version, candidate.artifactVersionRef.version);
    });

    it('reads the deployed bytes in a fresh owner, verifies fresh outcome, and restores exact baseline bytes', async (t) => {
      const loadedCalls = [];
      const freshOutcomeRef = ownerRef(`fresh-outcome:sha256:${'c'.repeat(64)}`);
      const restoreOutcomeRef = ownerRef(`restore-outcome:sha256:${'e'.repeat(64)}`);
      const loadedOutcomeRunner = {
        async collect(input) {
          loadedCalls.push(input);
          return input.mode === 'post_writeback'
            ? {
                status: 'fresh',
                outcomeReceiptRef: freshOutcomeRef,
                freshnessProofRef: ownerRef(`freshness-proof:sha256:${'d'.repeat(64)}`),
                deployedVersionRef: input.targetVersionRef,
                deployedArtifactSha256: input.version.artifactVersionRef.version,
                measuredAt: '2026-09-07T06:05:00.000Z',
              }
            : {
                status: 'restore_verified',
                outcomeReceiptRef: restoreOutcomeRef,
                freshnessProofRef: ownerRef(`freshness-proof:sha256:${'f'.repeat(64)}`),
                restoredVersionRef: input.version.artifactVersionRef,
                restoredArtifactSha256: input.version.artifactVersionRef.version,
                measuredAt: '2026-09-07T06:10:00.000Z',
              };
        },
      };
      const { baseline, candidate, contract, dataDir, owner, slotOwner } = await fixture(t, {
        loadedOutcomeRunner,
      });
      const current = await slotOwner.readCurrent();
      const deployed = await owner.writeback(writebackInput(current, candidate, contract.verificationReceiptRef));
      assert.equal(deployed.status, 'deployed');

      const reloadedSlot = createMicroduckControlSlotOwner({ dataDir });
      const reloadedOwner = createMicroduckControlOwnerPort({
        programRef,
        objectRef,
        baselineVersionRef: baseline.artifactVersionRef,
        slotOwner: reloadedSlot,
        resolveCandidate: async () => contract,
        loadedOutcomeRunner,
      });
      const fresh = await reloadedOwner.collectFreshOutcome({
        ...scope,
        deployedVersionRef: deployed.deployedVersionRef,
        writebackReceiptRef: deployed.writebackReceiptRef,
      });
      assert.equal(fresh.status, 'fresh');
      assert.equal(loadedCalls[0].mode, 'post_writeback');
      assert.deepEqual(loadedCalls[0].operationReceiptRef, deployed.writebackReceiptRef);
      assert.deepEqual(loadedCalls[0].targetVersionRef, deployed.deployedVersionRef);
      assert.deepEqual(Buffer.from(loadedCalls[0].version.configBytes), candidate.configBytes);
      assert.deepEqual(loadedCalls[0].version.evaluationReceiptRef, candidate.evaluationReceiptRef);

      const wrongReceipt = await reloadedOwner.rollback({
        ...scope,
        targetVersionRef: deployed.deployedVersionRef,
        deployedVersionRef: deployed.deployedVersionRef,
        rollbackVersionRef: baseline.artifactVersionRef,
        permissionRef: ownerRef('permission:simulator:walking:control-v1', 'b'.repeat(64)),
        writebackReceiptRef: ownerRef(`deploy:sha256:${'e'.repeat(64)}`),
        clientMessageId: 'restore-wrong-receipt',
      });
      assert.deepEqual(wrongReceipt, { status: 'blocked', code: 'rollback_failed' });
      assert.equal((await reloadedSlot.readCurrent()).targetVersionRef.version, candidate.artifactVersionRef.version);

      const restored = await reloadedOwner.rollback({
        ...scope,
        targetVersionRef: deployed.deployedVersionRef,
        deployedVersionRef: deployed.deployedVersionRef,
        rollbackVersionRef: baseline.artifactVersionRef,
        permissionRef: ownerRef('permission:simulator:walking:control-v1', 'b'.repeat(64)),
        writebackReceiptRef: deployed.writebackReceiptRef,
        referenceFreshOutcomeRef: fresh.outcomeReceiptRef,
        clientMessageId: 'restore-baseline',
      });
      assert.equal(restored.status, 'rolled_back');
      assert.deepEqual(Buffer.from((await reloadedSlot.readCurrent()).version.configBytes), baseline.configBytes);
      assert.deepEqual(restored.restoreOutcomeRef, restoreOutcomeRef);
      assert.equal(loadedCalls[1].mode, 'post_rollback');
      assert.deepEqual(loadedCalls[1].operationReceiptRef, restored.rollbackReceiptRef);
      assert.deepEqual(loadedCalls[1].deploymentReceiptRef, deployed.writebackReceiptRef);
      assert.deepEqual(loadedCalls[1].referenceFreshOutcomeRef, fresh.outcomeReceiptRef);
      assert.deepEqual(Buffer.from(loadedCalls[1].version.configBytes), baseline.configBytes);
      assert.deepEqual(loadedCalls[1].version.evaluationReceiptRef, baseline.evaluationReceiptRef);

      const restoredTarget = await reloadedSlot.readCurrent();
      const redeployed = await reloadedOwner.writeback(
        writebackInput(restoredTarget, candidate, contract.verificationReceiptRef, 'redeploy-candidate'),
      );
      assert.equal(redeployed.status, 'deployed');
      assert.notDeepEqual(redeployed.writebackReceiptRef, deployed.writebackReceiptRef);
      assert.deepEqual(
        await reloadedOwner.collectFreshOutcome({
          ...scope,
          deployedVersionRef: redeployed.deployedVersionRef,
          writebackReceiptRef: deployed.writebackReceiptRef,
        }),
        { status: 'blocked', code: 'fresh_outcome_missing' },
      );
      assert.deepEqual(
        await reloadedOwner.rollback({
          ...scope,
          targetVersionRef: redeployed.deployedVersionRef,
          deployedVersionRef: redeployed.deployedVersionRef,
          rollbackVersionRef: baseline.artifactVersionRef,
          permissionRef: ownerRef('permission:simulator:walking:control-v1', 'b'.repeat(64)),
          writebackReceiptRef: deployed.writebackReceiptRef,
          referenceFreshOutcomeRef: fresh.outcomeReceiptRef,
          clientMessageId: 'restore-stale-receipt',
        }),
        { status: 'blocked', code: 'rollback_failed' },
      );
    });

    it('propagates an incomplete holdout without touching owner state', async (t) => {
      const blocked = { status: 'blocked', code: 'holdout_incomplete' };
      const { candidate, contract, owner, slotOwner, statePath } = await fixture(t, {
        resolveCandidate: async () => blocked,
      });
      const current = await slotOwner.readCurrent();
      assert.deepEqual(
        await owner.resolveVerification({
          ...scope,
          candidateVersionRef: candidate.artifactVersionRef,
          evaluationReceiptRef,
          verificationReceiptRef: contract.verificationReceiptRef,
        }),
        blocked,
      );
      assert.deepEqual(
        await owner.writeback(writebackInput(current, candidate, contract.verificationReceiptRef)),
        blocked,
      );
      assert.equal((await slotOwner.readCurrent()).targetVersionRef.version, current.targetVersionRef.version);
      await assert.rejects(stat(statePath), { code: 'ENOENT' });
    });
  });
});

describe('microduck-control-restore', () => {
  describe('F311 Microduck physical restore verification', () => {
    it('keeps slot rollback truth while typed attempts distinguish mismatch from execution refusal', async (t) => {
      const cases = [
        {
          namespace: 'restore-outcome-attempt',
          expected: {
            kind: 'measured_mismatch',
            slotState: 'rolled_back',
            nextAction: 'investigate_reference_environment_or_determinism',
          },
        },
        {
          namespace: 'restore-execution-attempt',
          expected: {
            kind: 'execution_refusal',
            slotState: 'rolled_back',
            nextAction: 'retry_physical_restore_verification',
          },
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        let restoreAttempts = 0;
        const referenceFreshOutcomeRef = ownerRef(`fresh-outcome:sha256:${String(index + 6).repeat(64)}`);
        const restoreOutcomeRef = ownerRef(`restore-outcome:sha256:${String(index + 8).repeat(64)}`);
        const { baseline, candidate, contract, owner, slotOwner, statePath } = await controlOwnerFixture(t, {
          loadedOutcomeRunner: {
            async collect(input) {
              assert.equal(input.mode, 'post_rollback');
              assert.deepEqual(input.referenceFreshOutcomeRef, referenceFreshOutcomeRef);
              restoreAttempts += 1;
              if (testCase.namespace === 'restore-execution-attempt' && restoreAttempts === 2) {
                return {
                  status: 'restore_verified',
                  outcomeReceiptRef: restoreOutcomeRef,
                  freshnessProofRef: ownerRef(`freshness-proof:sha256:${'f'.repeat(64)}`),
                  restoredVersionRef: input.version.artifactVersionRef,
                  restoredArtifactSha256: input.version.artifactVersionRef.version,
                  measuredAt: '2026-09-07T06:20:00.000Z',
                };
              }
              return {
                status: 'blocked',
                code: 'rollback_failed',
                blockerRef: ownerRef(`${testCase.namespace}:sha256:${String(index + 4).repeat(64)}`),
              };
            },
          },
        });
        const current = await slotOwner.readCurrent();
        const deployed = await owner.writeback(
          controlWritebackInput(current, candidate, contract.verificationReceiptRef),
        );
        const rollbackInput = {
          ...scope,
          targetVersionRef: deployed.deployedVersionRef,
          deployedVersionRef: deployed.deployedVersionRef,
          rollbackVersionRef: baseline.artifactVersionRef,
          permissionRef: ownerRef('permission:simulator:walking:control-v1', 'b'.repeat(64)),
          writebackReceiptRef: deployed.writebackReceiptRef,
          referenceFreshOutcomeRef,
          clientMessageId: `restore-attempt-${index}`,
        };

        const attempted = await owner.rollback(rollbackInput);
        assert.equal(attempted.status, 'blocked');
        assert.equal(attempted.code, 'rollback_failed');
        assert.match(attempted.blockerRef.ownerStateRef, new RegExp(`^${testCase.namespace}:sha256:`, 'u'));
        assert.match(attempted.recoveryRef.ownerStateRef, /^rollback-receipt:sha256:/u);
        assert.deepEqual(diagnoseMicroduckRestoreAttempt(attempted), testCase.expected);
        assert.deepEqual(Buffer.from((await slotOwner.readCurrent()).version.configBytes), baseline.configBytes);

        if (testCase.namespace === 'restore-execution-attempt') {
          const snapshotAfterAttempt = await readFile(statePath, 'utf8');
          const retried = await owner.rollback(rollbackInput);
          assert.equal(retried.status, 'rolled_back');
          assert.deepEqual(retried.rollbackReceiptRef, attempted.recoveryRef);
          assert.deepEqual(retried.restoreOutcomeRef, restoreOutcomeRef);
          assert.equal(await readFile(statePath, 'utf8'), snapshotAfterAttempt);
        }
      }
    });
  });
});

describe('microduck-control-slot-owner', () => {
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');

  function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, canonicalize(item)]),
      );
    }
    return value;
  }

  const canonicalJson = (value) => `${JSON.stringify(canonicalize(value), null, 2)}\n`;
  const ownerRef = (ownerStateRef, version = ownerStateRef.slice(-64)) => ({
    ownerFeatureId: 'microduck-owner',
    ownerStateRef,
    version,
  });
  const policyRevision = '1'.repeat(40);
  const policyRef = `hf-space:pollen-robotics/microduck-simulator@${policyRevision}#app/public/policies/BEST_alpha_walking.onnx`;
  const policySha256 = '2'.repeat(64);
  const runnerRef = `runner:sha256:${'3'.repeat(64)}`;
  const evaluationEnvRef = `evaluation-env:sha256:${'4'.repeat(64)}`;

  function version(subjectId, actionScale, proof = '5') {
    const configBytes = Buffer.from(`${JSON.stringify({ actionScale, schemaVersion: 1 }, null, 2)}\n`);
    const configSha256 = sha256(configBytes);
    const configRef = `control-config:sha256:${configSha256}`;
    const artifactVersion = sha256(
      canonicalJson({
        artifactKind: 'microduck-control-package',
        configRef,
        evaluationEnvRef,
        policyRef,
        policySha256,
        runnerRef,
        schemaVersion: 1,
      }),
    );
    return {
      artifactVersionRef: {
        ownerFeatureId: 'microduck-owner',
        ownerStateRef: `control-package:sha256:${artifactVersion}`,
        version: artifactVersion,
        assetKind: 'control-package',
        assetId: subjectId,
      },
      configRef: ownerRef(configRef, configSha256),
      configBytes,
      policyVersionRef: {
        ownerFeatureId: 'microduck-owner',
        ownerStateRef: policyRef,
        version: policyRevision,
        assetKind: 'onnx-policy',
        assetId: 'walking',
      },
      policySha256,
      runnerRef: ownerRef(runnerRef),
      evaluationEnvRef: ownerRef(evaluationEnvRef),
      evaluationReceiptRef: ownerRef(`evaluation:sha256:${proof.repeat(64)}`),
      verificationReceiptRef: ownerRef(`verification:sha256:${proof.repeat(64)}`),
    };
  }

  async function fixture(t) {
    const dataDir = await mkdtemp(join(tmpdir(), 'f311-microduck-control-slot-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const baseline = version('baseline', 1, '5');
    const candidate = version('action-scale-110', 1.1, '6');
    const owner = createMicroduckControlSlotOwner({
      dataDir,
      initialVersion: baseline,
      now: () => '2026-09-07T05:00:00.000Z',
    });
    return { baseline, candidate, dataDir, owner };
  }

  describe('F311 Microduck owner-managed control slot', () => {
    it('CAS-deploys exact evaluated bytes and survives a fresh owner load', async (t) => {
      const { baseline, candidate, dataDir, owner } = await fixture(t);
      const statePath = join(dataDir, 'capability-evolution', 'microduck-owner-v1', 'control-slot.json');
      const initial = await owner.readCurrent();
      assert.equal(initial.status, 'resolved');
      assert.equal(initial.targetVersionRef.version, baseline.artifactVersionRef.version);
      await assert.rejects(stat(statePath), { code: 'ENOENT' });

      const stale = await owner.writeback({
        expectedTargetVersionRef: { ...initial.targetVersionRef, version: '0'.repeat(64) },
        candidateVersion: candidate,
        clientMessageId: 'deploy-stale',
      });
      assert.deepEqual(stale, { status: 'blocked', code: 'target_drift' });
      assert.equal((await owner.readCurrent()).targetVersionRef.version, baseline.artifactVersionRef.version);
      await assert.rejects(stat(statePath), { code: 'ENOENT' });

      const deployed = await owner.writeback({
        expectedTargetVersionRef: initial.targetVersionRef,
        candidateVersion: candidate,
        clientMessageId: 'deploy-action-scale-110',
      });
      assert.equal(deployed.status, 'deployed');
      assert.equal(deployed.deployedVersionRef.version, candidate.artifactVersionRef.version);
      assert.deepEqual(deployed.rollbackVersionRef, baseline.artifactVersionRef);
      assert.match(deployed.writebackReceiptRef.ownerStateRef, /^deploy:sha256:[a-f0-9]{64}$/u);

      const reloaded = createMicroduckControlSlotOwner({ dataDir });
      const current = await reloaded.readCurrent();
      assert.equal(current.status, 'resolved');
      assert.equal(current.targetVersionRef.version, candidate.artifactVersionRef.version);
      assert.deepEqual(current.version.artifactVersionRef, candidate.artifactVersionRef);
      assert.deepEqual(Buffer.from(current.version.configBytes), candidate.configBytes);

      assert.equal((await stat(statePath)).mode & 0o777, 0o600);
      assert.doesNotMatch(await readFile(statePath, 'utf8'), /programRef|approvalRef|proposalRef/u);
    });

    it('replays byte-identical operations and blocks id reuse with different bytes', async (t) => {
      const { candidate, owner } = await fixture(t);
      const initial = await owner.readCurrent();
      const input = {
        expectedTargetVersionRef: initial.targetVersionRef,
        candidateVersion: candidate,
        clientMessageId: 'deploy-once',
      };
      const first = await owner.writeback(input);
      assert.deepEqual(await owner.writeback(input), first);

      const collision = await owner.writeback({
        ...input,
        candidateVersion: version('action-scale-105', 1.05, '7'),
      });
      assert.deepEqual(collision, { status: 'blocked', code: 'writeback_failed' });
      assert.equal((await owner.readCurrent()).targetVersionRef.version, candidate.artifactVersionRef.version);
    });

    it('does not replay deployment or rollback success after a later state transition', async (t) => {
      const { baseline, candidate, owner } = await fixture(t);
      const initial = await owner.readCurrent();
      const deployInput = {
        expectedTargetVersionRef: initial.targetVersionRef,
        candidateVersion: candidate,
        clientMessageId: 'deploy-generation-one',
      };
      const firstDeploy = await owner.writeback(deployInput);
      assert.equal(firstDeploy.status, 'deployed');

      const rollbackInput = {
        expectedTargetVersionRef: firstDeploy.deployedVersionRef,
        rollbackVersionRef: firstDeploy.rollbackVersionRef,
        writebackReceiptRef: firstDeploy.writebackReceiptRef,
        clientMessageId: 'rollback-generation-one',
      };
      assert.equal((await owner.rollback(rollbackInput)).status, 'rolled_back');

      assert.deepEqual(await owner.writeback(deployInput), { status: 'blocked', code: 'writeback_failed' });
      assert.equal((await owner.readCurrent()).targetVersionRef.version, baseline.artifactVersionRef.version);

      const secondDeploy = await owner.writeback({ ...deployInput, clientMessageId: 'deploy-generation-two' });
      assert.equal(secondDeploy.status, 'deployed');
      assert.deepEqual(await owner.rollback(rollbackInput), { status: 'blocked', code: 'rollback_failed' });
      assert.equal((await owner.readCurrent()).targetVersionRef.version, candidate.artifactVersionRef.version);
    });

    it('restores exact stored bytes and serializes CAS across owner instances', async (t) => {
      const { baseline, candidate, dataDir, owner } = await fixture(t);
      const secondOwner = createMicroduckControlSlotOwner({ dataDir });
      const initial = await owner.readCurrent();
      const alternate = version('action-scale-105', 1.05, '7');
      const results = await Promise.all([
        owner.writeback({
          expectedTargetVersionRef: initial.targetVersionRef,
          candidateVersion: candidate,
          clientMessageId: 'race-110',
        }),
        secondOwner.writeback({
          expectedTargetVersionRef: initial.targetVersionRef,
          candidateVersion: alternate,
          clientMessageId: 'race-105',
        }),
      ]);
      assert.equal(results.filter((result) => result.status === 'deployed').length, 1);
      assert.deepEqual(
        results.find((result) => result.status === 'blocked'),
        {
          status: 'blocked',
          code: 'target_drift',
        },
      );

      const current = await owner.readCurrent();
      const deployment = results.find((result) => result.status === 'deployed');
      const rolledBack = await owner.rollback({
        expectedTargetVersionRef: current.targetVersionRef,
        rollbackVersionRef: baseline.artifactVersionRef,
        writebackReceiptRef: deployment.writebackReceiptRef,
        clientMessageId: 'restore-baseline',
      });
      assert.equal(rolledBack.status, 'rolled_back');
      assert.deepEqual(rolledBack.restoredVersionRef, baseline.artifactVersionRef);

      const reloaded = await createMicroduckControlSlotOwner({ dataDir }).readCurrent();
      assert.equal(reloaded.targetVersionRef.version, baseline.artifactVersionRef.version);
      assert.deepEqual(Buffer.from(reloaded.version.configBytes), baseline.configBytes);
    });
  });
});

describe('microduck-governance', () => {
  const ownerLineage = {
    programRef: ref('F311', 'program:microduck-show'),
    cycleRef: ref('F311', 'cycle:microduck-show:1'),
    interventionRef: ref('microduck-owner', `config-diff:sha256:${'c'.repeat(64)}`),
  };

  async function proposed() {
    const approval = fixture_3();
    const result = await approval.service.propose({
      caseActionRef: actionRef,
      clientMessageId: 'microduck-show-proposal',
      principal,
      ownerLineage,
    });
    assert.equal(result.status, 'published');
    return { approval, proposalRef: evalRepairProposalRef(result.proposalId), proposalId: result.proposalId };
  }

  describe('F311 Microduck canonical F266/F246 governance resolvers', () => {
    it('projects only an anchored, open proposal with exact F311 owner lineage', async () => {
      const context = await proposed();
      const resolver = createMicroduckProposalResolver(context.approval.eventLog);

      assert.deepEqual(await resolver.resolve({ proposalRef: context.proposalRef }), {
        status: 'pending',
        proposalRef: context.proposalRef,
        ...ownerLineage,
        targetVersionRef,
      });

      await context.approval.service.decide({
        proposalId: context.proposalId,
        decision: 'withdraw',
        reasonCode: 'not_now',
        decidedByUserId: principal.userId,
      });
      assert.deepEqual(await resolver.resolve({ proposalRef: context.proposalRef }), {
        status: 'blocked',
        code: 'approval_missing',
      });
    });

    it('projects an accepted F246 decision from the same canonical proposal and lineage', async () => {
      const context = await proposed();
      const accepted = await context.approval.service.decide({
        proposalId: context.proposalId,
        decision: 'accept',
        reasonCode: 'accepted_as_proposed',
        decidedByUserId: principal.userId,
      });
      assert.equal(accepted.status, 'accepted');
      const resolver = createMicroduckApprovalResolver(context.approval.eventLog);
      const resolved = await resolver.resolve({ proposalRef: context.proposalRef });

      assert.equal(resolved.status, 'approved');
      assert.deepEqual(resolved.proposalRef, context.proposalRef);
      assert.deepEqual(resolved.programRef, ownerLineage.programRef);
      assert.deepEqual(resolved.cycleRef, ownerLineage.cycleRef);
      assert.deepEqual(resolved.interventionRef, ownerLineage.interventionRef);
      assert.deepEqual(resolved.targetVersionRef, targetVersionRef);
      assert.equal(resolved.approvalRef.ownerFeatureId, 'F246');
    });

    it('rejects a canonically superseded proposal as stale', async () => {
      const context = await proposed();
      const superseded = await supersedeEvalRepairApproval({
        eventLog: context.approval.eventLog,
        caseId,
        proposalId: context.proposalId,
        owner: {
          ownerRef: ownerRef_3,
          ownerAuthorizationRef,
          targetVersionRef: { ...targetVersionRef, version: 'target-v2' },
          dispatchRef,
        },
        drift: 'target',
        occurredAt: '2026-09-04T02:00:00.000Z',
      });
      assert.equal(superseded.status, 'superseded');
      assert.deepEqual(
        await createMicroduckProposalResolver(context.approval.eventLog).resolve({
          proposalRef: context.proposalRef,
        }),
        { status: 'blocked', code: 'approval_missing' },
      );
    });

    it('fails closed when canonical lifecycle persistence is unavailable', async () => {
      const proposalRef = evalRepairProposalRef('unavailable');
      assert.deepEqual(await createMicroduckProposalResolver().resolve({ proposalRef }), {
        status: 'blocked',
        code: 'approval_missing',
      });
      assert.deepEqual(await createMicroduckApprovalResolver().resolve({ proposalRef }), {
        status: 'blocked',
        code: 'approval_missing',
      });
    });
  });
});

describe('microduck-owner-safety', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const programRef = {
    ownerFeatureId: 'F311',
    ownerStateRef: 'evolution-program:5073988075254b6eac9a0de0e3a27125',
  };
  const objectRef = {
    ownerFeatureId: 'microduck-owner',
    ownerStateRef: 'simulator:walking',
    version: '183f99a40bd7308da3e848de961ed32bb02624a5',
  };
  const scope = {
    programRef,
    cycleRef: {
      ownerFeatureId: 'F311',
      ownerStateRef: `evolution-cycle:${programRef.ownerStateRef}:1`,
    },
    objectRef,
  };

  function runtime(bindings) {
    const registration = new MicroduckOwnerRuntimeRegistration();
    registration.connect(bindings);
    return createMicroduckRuntimeAdapter({ registration });
  }

  describe('F311 local Microduck owner safety boundaries', () => {
    it('keeps walking publication readable when the merged football archive drifts', async () => {
      const preparation = await createMicroduckLocalOwnerBindings({
        repoRoot,
        readBytes: async (path) => {
          const bytes = await readFile(path);
          return path.endsWith('pipeline/football/README.md')
            ? Buffer.concat([bytes, Buffer.from('\nsource drift\n')])
            : bytes;
        },
      }).preparationReview({ programRef, objectRef });

      assert.equal(preparation.status, 'resolved');
      const footballArchive = preparation.groups.find((group) => group.title === '足球公开归档（新项目尚未建制）');
      assert.ok(footballArchive);
      assert.deepEqual(
        footballArchive.items.map((item) => [item.title, item.status]),
        [['足球公开归档', 'unavailable']],
      );
      assert.equal(
        preparation.groups.flatMap((group) => group.items).filter((item) => item.candidateVersionRef).length,
        3,
      );
      assert.ok(preparation.blockers.some((item) => item.code === 'football_public_archive_unavailable'));
    });

    it('keeps every paid or mutating path closed at the credential boundary', async () => {
      const bindings = createMicroduckLocalOwnerBindings({ repoRoot });
      const adapter = runtime(bindings);
      const permissionRef = { ownerFeatureId: 'F202', ownerStateRef: 'permission:microduck-local' };

      assert.deepEqual(
        await adapter.permission({
          ...scope,
          targetVersionRef: (await adapter.observe(scope)).targetVersionRef,
          permissionRef,
          operation: 'mutate',
        }),
        { status: 'blocked', code: 'permission_missing' },
      );
      assert.deepEqual(await bindings.owner.launchMutation(), { status: 'blocked', code: 'permission_missing' });
      assert.deepEqual(await bindings.owner.writeback(), { status: 'blocked', code: 'permission_missing' });
      assert.deepEqual(await bindings.owner.rollback(), { status: 'blocked', code: 'permission_missing' });
      assert.deepEqual(await bindings.owner.collectFreshOutcome(), {
        status: 'blocked',
        code: 'fresh_outcome_missing',
      });
    });

    it('fails closed on target, policy-smoke, or capture drift', async () => {
      const valid = createMicroduckLocalOwnerBindings({ repoRoot });
      assert.deepEqual(await valid.owner.observe({ ...scope, objectRef: { ...objectRef, version: '0'.repeat(40) } }), {
        status: 'blocked',
        code: 'target_drift',
      });

      const realReadText = (path) => readFile(path, 'utf8');
      const policyUrlDrift = createMicroduckLocalOwnerBindings({
        repoRoot,
        readText: async (path) => {
          const text = await realReadText(path);
          if (!path.endsWith('policies.json')) return text;
          const value = JSON.parse(text);
          value.policies.find((policy) => policy.id === 'baseline').url = 'https://example.invalid/policy.onnx';
          return JSON.stringify(value);
        },
      });
      assert.deepEqual(await policyUrlDrift.owner.observe(scope), {
        status: 'blocked',
        code: 'artifact_hash_mismatch',
      });

      const smokeDrift = createMicroduckLocalOwnerBindings({
        repoRoot,
        readText: async (path) => {
          const text = await realReadText(path);
          if (!path.endsWith('baseline-onnx-smoke.json')) return text;
          const value = JSON.parse(text);
          value.sha256 = '0'.repeat(64);
          return JSON.stringify(value);
        },
      });
      assert.deepEqual(await smokeDrift.owner.observe(scope), {
        status: 'blocked',
        code: 'artifact_hash_mismatch',
      });

      const smokeReceiptDrift = createMicroduckLocalOwnerBindings({
        repoRoot,
        readText: async (path) => {
          const text = await realReadText(path);
          if (!path.endsWith('baseline-onnx-smoke.json')) return text;
          const value = JSON.parse(text);
          value.receiptSha256 = 'f'.repeat(64);
          return JSON.stringify(value);
        },
      });
      assert.deepEqual(await smokeReceiptDrift.owner.observe(scope), {
        status: 'blocked',
        code: 'artifact_hash_mismatch',
      });

      const captureDrift = createMicroduckLocalOwnerBindings({
        repoRoot,
        readBytes: async () => new Uint8Array([1, 2, 3]),
      });
      const descriptor = (await valid.owner.observe(scope)).sceneMedia[0];
      assert.deepEqual(
        await captureDrift.owner.resolveShowMedia({
          ...scope,
          programSequence: 1,
          sceneIndex: descriptor.sceneIndex,
          captureRef: descriptor.captureRef,
        }),
        { status: 'blocked', code: 'artifact_hash_mismatch' },
      );
    });
  });
});
