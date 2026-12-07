import assert from 'node:assert/strict';
import { afterEach, before, describe, it, test } from 'node:test';
import Fastify from 'fastify';
import { changeSchema } from '../dist/routes/capability-evolution-program-schemas.js';
import {
  approved,
  awaitingApproval,
  base,
  changeOwner,
  deciding,
  exactTarget,
  measurementRefs,
  observingProgram,
  owner,
  proposed,
  refs,
  requestAuthority,
} from './capability-evolution-change.helper.mjs';

describe('change-fresh-outcome', () => {
  describe('F311 Phase 4 fresh outcome synchronization', () => {
    it('catches up one canonical edge at a time when owner completion outruns Program sync', async () => {
      const ownerPort = changeOwner();
      const fixture = await proposed(ownerPort);
      ownerPort.state.snapshot = {
        status: 'outcome',
        ...refs,
        approvalRef: owner('F246', 'approval:proposal-1'),
        interventionReceiptRef: owner('F202', 'mutation-receipt:m1'),
        assetVersionRef: exactTarget('v2'),
        outcomeReceiptRef: owner('F266', 'eval-repair-outcome:o1'),
        loadedRuntimeRef: owner('F302', 'loaded-runtime:alpha-v2'),
        freshnessProofRef: owner('F267', 'measurement-proof:post-load-o1'),
        changedAt: '2026-09-01T10:00:00.000Z',
        loadedAt: '2026-09-01T10:05:00.000Z',
        measuredAt: '2026-09-01T11:00:00.000Z',
      };

      const approved = await fixture.service.syncChange(base(fixture.programId, 8, 'catch-up-approval'));
      assert.equal(approved.projection.program.stage, 'writing_back');
      assert.equal(approved.projection.lineage.current.status, 'approved');
      const mutated = await fixture.service.syncChange(base(fixture.programId, 9, 'catch-up-mutation'));
      assert.equal(mutated.projection.program.stage, 'revalidating');
      assert.equal(mutated.projection.lineage.current.status, 'changed');
      const outcome = await fixture.service.syncChange(base(fixture.programId, 10, 'catch-up-outcome'));
      assert.equal(outcome.projection.program.stage, 'deciding');
      assert.equal(outcome.projection.lineage.current.status, 'outcome');
      assert.equal(ownerPort.state.resolveCalls, 3);
    });

    it('requires owner mutation receipt and a post-load fresh outcome, never merge-only evidence', async () => {
      const ownerPort = changeOwner();
      const fixture = await approved(ownerPort);
      ownerPort.state.snapshot = {
        status: 'outcome',
        ...refs,
        approvalRef: owner('F246', 'approval:proposal-1'),
        interventionReceiptRef: owner('F202', 'mutation-receipt:m1'),
        assetVersionRef: exactTarget('v2'),
        outcomeReceiptRef: owner('F266', 'eval-repair-outcome:o1'),
        // A merge SHA is not a loaded runtime or a freshness proof.
        mergedRef: owner('F202', 'git-merge:deadbeef'),
      };
      await assert.rejects(
        fixture.service.syncChange(base(fixture.programId, 9, 'sync-merge-only-outcome')),
        /loaded runtime|assetVersionRef|timestamp/i,
      );
      assert.equal((await fixture.service.get(fixture.programId)).program.stage, 'writing_back');
    });

    it('links mutation and only then accepts a temporally fresh post-load outcome', async () => {
      const ownerPort = changeOwner();
      const fixture = await deciding(ownerPort);
      const projection = await fixture.service.get(fixture.programId);
      assert.equal(projection.lineage.current.interventionReceiptRef.ownerStateRef, 'mutation-receipt:m1');
      assert.equal(projection.lineage.current.outcomeReceiptRef.ownerStateRef, 'eval-repair-outcome:o1');
      assert.equal(projection.lineage.current.assetVersionRef.version, 'v2');
    });

    it('rejects a fresh-looking outcome for any version except the linked mutation version', async () => {
      const ownerPort = changeOwner();
      const fixture = await approved(ownerPort);
      ownerPort.state.snapshot = {
        status: 'mutated',
        ...refs,
        approvalRef: owner('F246', 'approval:proposal-1'),
        interventionReceiptRef: owner('F202', 'mutation-receipt:m1'),
        assetVersionRef: exactTarget('v2'),
        loadedRuntimeRef: owner('F302', 'loaded-runtime:alpha-v2'),
        changedAt: '2026-09-01T10:00:00.000Z',
        loadedAt: '2026-09-01T10:05:00.000Z',
      };
      await fixture.service.syncChange(base(fixture.programId, 9, 'sync-mutation'));
      ownerPort.state.snapshot = {
        status: 'outcome',
        ...refs,
        approvalRef: owner('F246', 'approval:proposal-1'),
        interventionReceiptRef: owner('F202', 'mutation-receipt:m1'),
        assetVersionRef: exactTarget('v3'),
        outcomeReceiptRef: owner('F266', 'eval-repair-outcome:o-wrong-version'),
        loadedRuntimeRef: owner('F302', 'loaded-runtime:alpha-v3'),
        freshnessProofRef: owner('F267', 'measurement-proof:post-load-v3'),
        changedAt: '2026-09-01T10:00:00.000Z',
        loadedAt: '2026-09-01T10:05:00.000Z',
        measuredAt: '2026-09-01T11:00:00.000Z',
      };
      await assert.rejects(
        fixture.service.syncChange(base(fixture.programId, 10, 'sync-wrong-version-outcome')),
        /linked intervention version/,
      );
      assert.equal((await fixture.service.get(fixture.programId)).program.stage, 'revalidating');
    });
  });
});

describe('change-outcome', () => {
  describe('F311 Phase 4 governed change proposal bridge', () => {
    it('fails closed before owner contact when proposal authority is absent', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      await assert.rejects(
        fixture.service.proposeChange(base(fixture.programId, 7, 'propose-without-authority')),
        /authenticated invocation authority/,
      );
      assert.equal(ownerPort.state.requestCalls, 0);
    });

    it('does not contact the change owner from an observe/insufficient Program', async () => {
      const ownerPort = changeOwner();
      const { service, programId } = await observingProgram({
        changeOwner: ownerPort,
        bundle: { ownerDecisionStatus: 'insufficient' },
      });
      await service.linkMeasurement({ ...base(programId, 4, 'measure'), ...measurementRefs() });
      await assert.rejects(
        service.proposeChange({ ...base(programId, 5, 'propose-change'), requestAuthority }),
        /awaiting_approval/,
      );
      assert.equal(ownerPort.state.requestCalls, 0);
      assert.equal(ownerPort.state.resolveCalls, 0);
    });

    it('submits only refs and makes proposal retries exactly once', async () => {
      const ownerPort = changeOwner();
      const fixture = await proposed(ownerPort);
      const duplicate = await fixture.service.proposeChange({
        ...base(fixture.programId, 7, 'propose-change'),
        requestAuthority,
      });
      assert.equal(duplicate.outcome, 'duplicate');
      assert.equal(ownerPort.state.requestCalls, 1);
      const lineage = duplicate.projection.lineage;
      assert.equal(lineage.current.caseRef.ownerStateRef, refs.caseRef.ownerStateRef);
      assert.equal(lineage.current.proposalRef.ownerStateRef, refs.proposalRef.ownerStateRef);
      assert.equal(lineage.current.ownerAuthorizationRef.ownerStateRef, refs.ownerAuthorizationRef.ownerStateRef);
      assert.equal(lineage.current.targetVersionRef.version, 'v1');
      assert.equal(JSON.stringify(lineage).includes('approvalPayload'), false);
      assert.equal(JSON.stringify(lineage).includes('mutationPayload'), false);
    });

    it('reuses the owner idempotency key after a crash between Approval request and Program append', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      const requests = new Map();
      const requestKeys = [];
      let approvalExecutions = 0;
      ownerPort.requestApproval = async (input) => {
        ownerPort.state.requestCalls += 1;
        requestKeys.push(input.clientMessageId);
        let response = requests.get(input.clientMessageId);
        if (!response) {
          approvalExecutions += 1;
          response = { status: 'pending', ...refs };
          requests.set(input.clientMessageId, response);
        }
        return response;
      };
      const append = fixture.eventLog.append.bind(fixture.eventLog);
      let crashBeforeProgramAppend = true;
      fixture.eventLog.append = async (envelope) => {
        if (crashBeforeProgramAppend && envelope.event.type === 'change_cycle_linked') {
          crashBeforeProgramAppend = false;
          throw new Error('simulated crash after Approval request');
        }
        return append(envelope);
      };
      const command = {
        ...base(fixture.programId, 7, 'propose-crash-window'),
        requestAuthority,
      };
      await assert.rejects(fixture.service.proposeChange(command), /simulated crash/);
      const retried = await fixture.service.proposeChange(command);

      assert.equal(retried.outcome, 'appended');
      assert.deepEqual(requestKeys, ['propose-crash-window', 'propose-crash-window']);
      assert.equal(approvalExecutions, 1);
      assert.equal(retried.projection.lineage.current.proposalRef.ownerStateRef, refs.proposalRef.ownerStateRef);
    });

    it('fails closed when the owner cannot prove permission for the exact mutation surface', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      ownerPort.state.requestResult = {
        status: 'pending',
        caseRef: refs.caseRef,
        proposalRef: refs.proposalRef,
        targetVersionRef: refs.targetVersionRef,
      };
      await assert.rejects(
        fixture.service.proposeChange({
          ...base(fixture.programId, 7, 'propose-without-owner-permission'),
          requestAuthority,
        }),
        /owner authorization/i,
      );
      assert.equal((await fixture.service.get(fixture.programId)).program.sequence, 7);
    });

    it('returns an owner-backed typed blocker without appending local lifecycle state', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      ownerPort.state.requestResult = {
        status: 'blocked',
        reason: 'owner_authorization_missing',
        blockerRef: owner('external-asset-owner', 'permission-blocker:surface-not-authorized'),
      };
      const result = await fixture.service.proposeChange({
        ...base(fixture.programId, 7, 'propose-blocked-by-owner'),
        requestAuthority,
      });
      assert.equal(result.outcome, 'blocked');
      assert.equal(result.blockerRef.ownerFeatureId, 'external-asset-owner');
      assert.equal(result.blockerRef.ownerStateRef, 'permission-blocker:surface-not-authorized');
      assert.equal(result.projection.program.sequence, 7);
      assert.equal(result.projection.lineage.current, undefined);
    });

    it('rejects owner result statuses outside the ref-only approval algebra', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      ownerPort.state.requestResult = {
        status: 'not_required',
        ...refs,
      };

      await assert.rejects(
        fixture.service.proposeChange({
          ...base(fixture.programId, 7, 'propose-owner-status-leak'),
          requestAuthority,
        }),
        /unsupported approval status/i,
      );
      assert.equal((await fixture.service.get(fixture.programId)).program.sequence, 7);
    });

    it('rejects a stale proposal sequence before contacting the owner', async () => {
      const ownerPort = changeOwner();
      const fixture = await awaitingApproval(ownerPort);
      const conflict = await fixture.service.proposeChange({
        ...base(fixture.programId, 6, 'stale-propose-change'),
        requestAuthority,
      });
      assert.equal(conflict.outcome, 'conflict');
      assert.equal(conflict.actualSequence, 7);
      assert.equal(ownerPort.state.requestCalls, 0);
    });

    it('rejects a second active proposal instead of delegating duplicate custody', async () => {
      const ownerPort = changeOwner();
      const fixture = await proposed(ownerPort);
      await assert.rejects(
        fixture.service.proposeChange({
          ...base(fixture.programId, 8, 'another-proposal'),
          requestAuthority,
        }),
        /already has an active canonical change proposal/,
      );
      assert.equal(ownerPort.state.requestCalls, 1);
    });

    it('keeps Approval, owner and receipt truth out of the public change command', () => {
      const clean = {
        expectedSequence: 8,
        clientMessageId: 'change-command',
        action: { kind: 'sync' },
      };
      assert.equal(changeSchema.safeParse(clean).success, true);
      for (const smuggled of [
        { ...clean, approvalRef: owner('F246', 'approval:forged') },
        { ...clean, action: { ...clean.action, proposalRef: owner('F266', 'eval-repair-proposal:forged') } },
        { ...clean, interventionReceiptRef: owner('F202', 'mutation-receipt:forged') },
        { ...clean, outcomeReceiptRef: owner('F266', 'eval-repair-outcome:forged') },
      ]) {
        assert.equal(changeSchema.safeParse(smuggled).success, false);
      }
    });
  });
});

describe('change-route-guards', () => {
  let capabilityEvolutionProgramRoutes;
  let EvolutionProgramServiceError;
  const apps = [];

  before(async () => {
    ({ capabilityEvolutionProgramRoutes } = await import('../dist/routes/capability-evolution-program-routes.js'));
    ({ EvolutionProgramServiceError } = await import(
      '../dist/infrastructure/capability-evolution/program-command-contract.js'
    ));
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  const programId = 'evolution-program:33333333333333333333333333333333';
  const projection = { program: { programId, workspaceId: 'user:operator', sequence: 8 } };

  const serviceWith = (overrides = {}) => ({
    get: async () => projection,
    proposeChange: async () => ({ outcome: 'waiting', projection }),
    syncChange: async () => ({ outcome: 'waiting', projection }),
    decideChange: async () => ({ outcome: 'appended', projection }),
    ...overrides,
  });

  async function appWith(service, principal = { kind: 'session', userId: 'operator' }) {
    const app = Fastify();
    if (principal) {
      app.addHook('preHandler', (request, _reply, done) => {
        if (principal.kind === 'session') request.sessionUserId = principal.userId;
        else {
          request.callbackPrincipal = principal;
          if (principal.kind === 'invocation') {
            request.callbackAuth = {
              ...principal,
              callbackToken: 'secret',
              ownerAuthProvenance: { kind: 'session', userId: principal.userId },
              originTriggerMessageId: principal.originMessageId,
              clientMessageIds: new Set(),
              createdAt: 1,
              expiresAt: null,
              state: 'active',
            };
          }
        }
        done();
      });
    }
    await app.register(capabilityEvolutionProgramRoutes, { service });
    apps.push(app);
    return app;
  }

  const payload = (action) => ({
    expectedSequence: 8,
    clientMessageId: 'change-1',
    action,
  });

  describe('F311 Phase 4 change API terminal guards', () => {
    it('reports an unwired F266/F313 owner as unavailable instead of fabricating local state', async () => {
      const app = await appWith(
        serviceWith({
          proposeChange: async () => {
            throw new EvolutionProgramServiceError(
              'owner_contract_unavailable',
              'F266/F313 change owner contract is unavailable',
            );
          },
        }),
        {
          kind: 'invocation',
          invocationId: 'inv-phase4',
          threadId: 'thread-phase4',
          userId: 'operator',
          catId: 'codex-sol',
          originMessageId: 'message-phase4',
        },
      );
      const response = await app.inject({
        method: 'POST',
        url: `/api/capability-evolution/programs/${programId}/changes`,
        payload: payload({ kind: 'propose' }),
      });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error, 'owner_contract_unavailable');
    });

    it('keeps unauthenticated and cross-workspace callers out', async () => {
      const unauthenticated = await appWith(serviceWith(), null);
      assert.equal(
        (
          await unauthenticated.inject({
            method: 'POST',
            url: `/api/capability-evolution/programs/${programId}/changes`,
            payload: payload({ kind: 'sync' }),
          })
        ).statusCode,
        401,
      );

      const other = await appWith(serviceWith(), { kind: 'session', userId: 'other' });
      assert.equal(
        (
          await other.inject({
            method: 'POST',
            url: `/api/capability-evolution/programs/${programId}/changes`,
            payload: payload({ kind: 'sync' }),
          })
        ).statusCode,
        404,
      );
    });
  });
});
