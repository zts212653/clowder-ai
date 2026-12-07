import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  ALL_CELLS,
  COHORT,
  candidate,
  completeCard,
  loadEvaluationModules,
  ownerRef,
  RESULT,
  rejudgeCell,
  rubricRef,
  UNCERTAINTY,
  validMeasurementInput,
} from './capability-evolution-attribution.helper.mjs';

describe('F311 Phase 3 measurement join and rubric comparability', () => {
  let assessMeasurementJoin;
  let assessRubricComparability;

  before(async () => {
    ({ assessMeasurementJoin, assessRubricComparability } = await loadEvaluationModules());
  });

  describe('measurement join stays ref-only and fails closed', () => {
    it('accepts a complete owner-backed measurement bundle', () => {
      const assessment = assessMeasurementJoin(validMeasurementInput());
      assert.equal(assessment.validity, 'valid');
      assert.deepEqual(assessment.reasons, []);
      assert.equal(assessment.event.type, 'measurement_linked');
      assert.deepEqual(assessment.event.measurementResultRef, RESULT);
      assert.equal(assessment.event.validity, 'valid');
      // The reason and evidence are persisted so a restart can explain itself.
      assert.deepEqual(assessment.event.reasonCodes, []);
      assert.equal(assessment.event.uncertaintyBasis, 'interval');
      assert.ok(assessment.event.evidenceRefs.length > 0);
    });

    it('honours the owner insufficient verdict instead of re-deciding it', () => {
      const assessment = assessMeasurementJoin(validMeasurementInput({ ownerDecisionStatus: 'insufficient' }));
      assert.equal(assessment.validity, 'insufficient');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'owner_declared_insufficient'));
      assert.equal(assessment.event.validity, 'insufficient');
    });

    it('treats a not-estimable uncertainty basis as insufficient', () => {
      const assessment = assessMeasurementJoin(
        validMeasurementInput({ uncertainty: { evidenceRef: UNCERTAINTY, basis: 'not_estimable' } }),
      );
      assert.equal(assessment.validity, 'insufficient');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'uncertainty_not_estimable'));
    });

    it('rejects F311-owned evidence so the control plane cannot own measurement truth', () => {
      const assessment = assessMeasurementJoin(
        validMeasurementInput({ frozenCohortRef: ownerRef('F311', 'local-cohort:copy') }),
      );
      assert.equal(assessment.validity, 'insufficient');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'f311_cannot_own_evidence'));
    });

    it('is insufficient when the frozen cohort, baseline, exposure proof or uncertainty is missing', () => {
      for (const [field, code] of [
        ['frozenCohortRef', 'frozen_cohort_missing'],
        ['baselineRef', 'baseline_missing'],
        ['exposureProofRef', 'exposure_proof_missing'],
        ['uncertainty', 'uncertainty_evidence_missing'],
      ]) {
        const assessment = assessMeasurementJoin(validMeasurementInput({ [field]: undefined }));
        assert.equal(assessment.validity, 'insufficient', field);
        assert.ok(
          assessment.reasons.some((reason) => reason.code === code),
          `${field} should raise ${code}`,
        );
      }
    });
  });

  describe('rubric version changes need a 2x2 rejudge or a rebuilt baseline', () => {
    it('is comparable when the rubric version did not move', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v3'),
      });
      assert.equal(assessment.comparability, 'comparable');
      assert.equal(assessment.mode, 'unchanged');
    });

    it('refuses to call a versionless rubric unchanged', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef(undefined),
        currentRubricRef: rubricRef(undefined),
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rubric_version_missing'));
    });

    it('applies the F311 ownership guard to rubric and rejudge refs', () => {
      const ownedRubric = { ...rubricRef('v4'), ownerFeatureId: 'F311' };
      const owned = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: ownedRubric,
        rejudge: { frozenCohortRef: COHORT, cells: ALL_CELLS },
      });
      assert.equal(owned.comparability, 'incomparable');
      assert.ok(owned.reasons.some((reason) => reason.code === 'f311_cannot_own_evidence'));

      const ownedCell = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: {
          frozenCohortRef: COHORT,
          cells: [
            ...ALL_CELLS.slice(0, 3),
            { rubric: 'current', candidate: 'current', resultRef: ownerRef('F311', 'local-rejudge:copy') },
          ],
        },
      });
      assert.equal(ownedCell.comparability, 'incomparable');
      assert.ok(ownedCell.reasons.some((reason) => reason.code === 'f311_cannot_own_evidence'));
    });

    it('rejects a 2x2 that fills one coordinate twice instead of covering all four', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: {
          frozenCohortRef: COHORT,
          cells: [
            ...ALL_CELLS,
            { rubric: 'previous', candidate: 'previous', resultRef: ownerRef('F267', 'rejudge-result:extra') },
          ],
        },
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rejudge_duplicate_cell'));
    });

    it('keeps both rubric versions in the evidence trail', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: { frozenCohortRef: COHORT, cells: ALL_CELLS },
      });
      const versions = assessment.evidenceRefs.filter((ref) => ref.ownerStateRef === 'rubric:evolve-video-skill');
      assert.deepEqual(
        versions.map((ref) => ref.version),
        ['v3', 'v4'],
      );
    });

    it('is comparable after a complete 2x2 rejudge on the same frozen cohort', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: { frozenCohortRef: COHORT, cells: ALL_CELLS },
      });
      assert.equal(assessment.comparability, 'comparable');
      assert.equal(assessment.mode, 'two_by_two_rejudge');
      assert.deepEqual(assessment.missingCells, []);
    });

    it('is comparable when the owner rebuilt the baseline instead', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        baselineRebuildRef: ownerRef('F267', 'measurement-baseline:evolve-video-skill:v4-rebuild'),
      });
      assert.equal(assessment.comparability, 'comparable');
      assert.equal(assessment.mode, 'baseline_rebuild');
    });

    it('is incomparable and names the missing cells when the 2x2 is partial', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: { frozenCohortRef: COHORT, cells: ALL_CELLS.slice(0, 3) },
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.equal(assessment.spliceAllowed, false);
      assert.deepEqual(assessment.missingCells, [{ rubric: 'current', candidate: 'current' }]);
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rejudge_incomplete'));
    });

    it('rejects a rejudge that reuses one result for several cells', () => {
      const shared = rejudgeCell('previous', 'previous').resultRef;
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: { frozenCohortRef: COHORT, cells: ALL_CELLS.map((cell) => ({ ...cell, resultRef: shared })) },
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rejudge_cell_reused'));
    });

    it('rejects a rejudge run on a different cohort than the frozen one', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
        rejudge: { frozenCohortRef: ownerRef('F267', 'frozen-cohort:other'), cells: ALL_CELLS },
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rejudge_cohort_drift'));
    });

    it('is incomparable when the rubric moved with no rejudge and no rebuild', () => {
      const assessment = assessRubricComparability({
        frozenCohortRef: COHORT,
        previousRubricRef: rubricRef('v3'),
        currentRubricRef: rubricRef('v4'),
      });
      assert.equal(assessment.comparability, 'incomparable');
      assert.ok(assessment.reasons.some((reason) => reason.code === 'rubric_version_changed_without_rejudge'));
    });
  });
});

describe('attribution-gate', () => {
  describe('F311 Phase 3 intervention gate', () => {
    let assessMeasurementJoin;
    let assessRubricComparability;
    let resolveAttribution;
    let evaluateInterventionGate;
    let toAttributionGateView;

    before(async () => {
      ({
        assessMeasurementJoin,
        assessRubricComparability,
        resolveAttribution,
        evaluateInterventionGate,
        toAttributionGateView,
      } = await loadEvaluationModules());
    });

    describe('intervention gate guards Change Review', () => {
      const attributed = () =>
        resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: assessRubricComparability({
            frozenCohortRef: COHORT,
            previousRubricRef: rubricRef('v3'),
            currentRubricRef: rubricRef('v3'),
          }),
          candidates: [candidate('execution', true)],
        });

      const gateInput = (cardOverrides) => ({
        attribution: toAttributionGateView(attributed()),
        proposedAction: 'fix',
        card: completeCard(cardOverrides),
        interventionLayerRef: ownerRef('F202', 'intervention-layer:skill:video-forge'),
        gateReceiptRef: ownerRef('F267', 'intervention-gate-receipt:evolve-video-skill:c1'),
      });

      it('opens Change Review only with a complete owner-held card', () => {
        const verdict = evaluateInterventionGate(gateInput());
        assert.equal(verdict.status, 'ready');
        assert.deepEqual(verdict.blockers, []);
        assert.equal(verdict.event.type, 'intervention_linked');
        assert.deepEqual(verdict.event.interventionCardRef, completeCard().cardRef);
      });

      it('blocks when any required card component is missing', () => {
        const matrix = [
          ['causalHypothesisRef', 'causal_hypothesis_missing'],
          ['expectedDeltaRef', 'expected_delta_missing'],
          ['replayCohortRef', 'replay_cohort_missing'],
          ['promotionHoldoutRef', 'promotion_holdout_missing'],
          ['holdoutExposureProofRef', 'holdout_exposure_proof_missing'],
          ['interventionFalsifierRef', 'intervention_falsifier_missing'],
          ['rubricReopenTriggerRef', 'rubric_reopen_trigger_missing'],
          ['costRef', 'cost_missing'],
          ['rollbackRef', 'rollback_missing'],
        ];
        for (const [field, code] of matrix) {
          const verdict = evaluateInterventionGate(gateInput({ [field]: undefined }));
          assert.equal(verdict.status, 'blocked', field);
          assert.equal(verdict.event, undefined, field);
          assert.ok(
            verdict.blockers.some((blocker) => blocker.code === code),
            `${field} should raise ${code}`,
          );
        }
      });

      it('blocks empty guardrails and single-sided competing attributions', () => {
        assert.ok(
          evaluateInterventionGate(gateInput({ guardrailRefs: [] })).blockers.some(
            (blocker) => blocker.code === 'guardrails_missing',
          ),
        );
        const single = evaluateInterventionGate(
          gateInput({ competingAttributionRefs: [ownerRef('F267', 'competing-attribution:harness')] }),
        );
        assert.ok(single.blockers.some((blocker) => blocker.code === 'competing_attributions_missing'));
      });

      it('blocks a holdout that is the replay cohort or already optimizer-exposed', () => {
        const reused = evaluateInterventionGate(gateInput({ promotionHoldoutRef: COHORT }));
        assert.ok(reused.blockers.some((blocker) => blocker.code === 'promotion_holdout_contaminated'));
        const exposed = evaluateInterventionGate(gateInput({ holdoutOptimizerExposed: true }));
        assert.ok(exposed.blockers.some((blocker) => blocker.code === 'promotion_holdout_contaminated'));
      });

      it('fails closed when the holdout exposure status was never declared', () => {
        const verdict = evaluateInterventionGate(gateInput({ holdoutOptimizerExposed: undefined }));
        assert.equal(verdict.status, 'blocked');
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'holdout_exposure_status_missing'));
      });

      it('does not let one attribution repeated twice pass as two competing ones', () => {
        const duplicate = ownerRef('F267', 'competing-attribution:harness');
        const verdict = evaluateInterventionGate(
          gateInput({ competingAttributionRefs: [duplicate, { ...duplicate }] }),
        );
        assert.equal(verdict.status, 'blocked');
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'competing_attributions_missing'));
      });

      it('blocks a card that F311 would own itself', () => {
        const verdict = evaluateInterventionGate(gateInput({ cardRef: ownerRef('F311', 'local-card:copy') }));
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'intervention_card_not_owner_held'));
      });

      it('blocks a missing card entirely', () => {
        const verdict = evaluateInterventionGate({ attribution: toAttributionGateView(attributed()) });
        assert.equal(verdict.status, 'blocked');
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'intervention_card_missing'));
      });

      it('blocks a perfect card when the attribution is not actionable', () => {
        const unresolved = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: assessRubricComparability({
            frozenCohortRef: COHORT,
            previousRubricRef: rubricRef('v3'),
            currentRubricRef: rubricRef('v3'),
          }),
          candidates: [candidate('execution', true), candidate('rubric', true)],
        });
        const verdict = evaluateInterventionGate({ ...gateInput(), attribution: toAttributionGateView(unresolved) });
        assert.equal(verdict.status, 'blocked');
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'attribution_not_actionable'));
      });

      it('keeps owner-declared observe on the zero-approval lane even when a card exists', () => {
        const verdict = evaluateInterventionGate({ ...gateInput(), proposedAction: 'keep_observe' });
        assert.equal(verdict.status, 'blocked');
        assert.equal(verdict.event, undefined);
        assert.equal(verdict.fallbackEvent.result, 'observe');
        assert.ok(verdict.blockers.some((blocker) => blocker.code === 'intervention_not_authority_requesting'));
      });

      it('offers a zero-approval fallback and human why-not-change text when blocked', () => {
        const verdict = evaluateInterventionGate({
          attribution: toAttributionGateView(attributed()),
          proposedAction: 'fix',
        });
        assert.equal(verdict.fallbackEvent.type, 'observe_or_insufficient_recorded');
        assert.equal(verdict.fallbackEvent.result, 'observe');
        assert.deepEqual(
          verdict.fallbackEvent.gateBlockers.map((entry) => entry.code),
          ['intervention_card_missing'],
        );
        assert.ok(verdict.whyNotChange.length > 0);
        assert.ok(verdict.whyNotChange.every((line) => typeof line === 'string' && line.length > 0));
      });

      it('falls back to insufficient when the evidence itself was not usable', () => {
        const insufficient = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput({ ownerDecisionStatus: 'insufficient' })),
          comparability: assessRubricComparability({
            frozenCohortRef: COHORT,
            previousRubricRef: rubricRef('v3'),
            currentRubricRef: rubricRef('v3'),
          }),
          candidates: [],
        });
        const verdict = evaluateInterventionGate({ attribution: toAttributionGateView(insufficient) });
        assert.equal(verdict.fallbackEvent.result, 'insufficient');
      });
    });
  });
});

describe('attribution-layers', () => {
  describe('F311 Phase 3 four-layer attribution', () => {
    let assessMeasurementJoin;
    let assessRubricComparability;
    let resolveAttribution;

    before(async () => {
      ({ assessMeasurementJoin, assessRubricComparability, resolveAttribution } = await loadEvaluationModules());
    });

    describe('attribution records real hits only', () => {
      const comparable = () =>
        assessRubricComparability({
          frozenCohortRef: COHORT,
          previousRubricRef: rubricRef('v3'),
          currentRubricRef: rubricRef('v3'),
        });

      it('attributes a single discriminating layer and never claims coverage it does not have', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: comparable(),
          candidates: [candidate('execution', true), candidate('harness', false)],
        });
        assert.equal(assessment.verdict, 'attributed');
        assert.equal(assessment.primaryLayer, 'execution');
        assert.deepEqual(assessment.assessedLayers, ['execution', 'harness']);
        assert.deepEqual(assessment.notAssessedLayers, ['rubric', 'observation']);
        assert.equal(assessment.disposition, 'intervention_candidate');
        assert.equal(assessment.event.type, 'attribution_linked');

        const { diagnosis } = assessment.event;
        assert.equal(diagnosis.verdict, 'attributed');
        assert.equal(diagnosis.primaryLayer, 'execution');
        assert.deepEqual(diagnosis.assessedLayers, ['execution', 'harness']);
        assert.deepEqual(diagnosis.competingLayers, ['execution']);
        assert.equal(diagnosis.uncertaintyBasis, 'interval');
        assert.equal(diagnosis.comparabilityMode, 'unchanged');
        assert.ok(diagnosis.evidenceRefs.length > 0);
        // Derived, never persisted: "nobody looked" must not harden into "ruled out".
        assert.equal(diagnosis.notAssessedLayers, undefined);
        const keys = diagnosis.evidenceRefs.map((ref) => `${ref.ownerFeatureId} ${ref.ownerStateRef}`);
        assert.equal(new Set(keys).size, keys.length);
      });

      it('carries the failure codes into the durable diagnosis snapshot', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput({ ownerDecisionStatus: 'insufficient' })),
          comparability: comparable(),
          candidates: [candidate('execution', true)],
        });
        assert.equal(assessment.event.diagnosis.verdict, 'insufficient');
        assert.equal(assessment.event.diagnosis.primaryLayer, undefined);
        assert.ok(assessment.event.diagnosis.reasonCodes.includes('measurement_insufficient'));
        assert.ok(assessment.event.diagnosis.reasonCodes.includes('owner_declared_insufficient'));
      });

      it('supports all four layers as first-class candidates', () => {
        for (const layer of ['execution', 'harness', 'rubric', 'observation']) {
          const assessment = resolveAttribution({
            programId: 'prog-evolve-video-skill',
            cycle: 1,
            measurement: assessMeasurementJoin(validMeasurementInput()),
            comparability: comparable(),
            candidates: [candidate(layer, true)],
          });
          assert.equal(assessment.verdict, 'attributed', layer);
          assert.equal(assessment.primaryLayer, layer);
        }
      });

      it('is unresolved when several layers stay equally supported', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: comparable(),
          candidates: [candidate('execution', true), candidate('observation', true)],
        });
        assert.equal(assessment.verdict, 'unresolved');
        assert.equal(assessment.primaryLayer, undefined);
        assert.deepEqual(assessment.competingLayers, ['execution', 'observation']);
        assert.equal(assessment.disposition, 'no_intervention');
      });

      it('is unresolved when nothing discriminates', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: comparable(),
          candidates: [candidate('harness', false)],
        });
        assert.equal(assessment.verdict, 'unresolved');
        assert.ok(assessment.reasons.some((reason) => reason.code === 'no_discriminating_evidence'));
      });

      it('drops candidates with no owner evidence instead of counting them', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: comparable(),
          candidates: [candidate('execution', true), { layer: 'rubric', discriminating: true, evidenceRefs: [] }],
        });
        assert.equal(assessment.verdict, 'attributed');
        assert.equal(assessment.primaryLayer, 'execution');
        assert.ok(assessment.notAssessedLayers.includes('rubric'));
        assert.ok(assessment.reasons.some((reason) => reason.code === 'attribution_candidate_without_evidence'));
      });

      it('reports insufficient before looking at candidates when measurement is insufficient', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput({ ownerDecisionStatus: 'insufficient' })),
          comparability: comparable(),
          candidates: [candidate('execution', true)],
        });
        assert.equal(assessment.verdict, 'insufficient');
        assert.equal(assessment.primaryLayer, undefined);
        assert.equal(assessment.disposition, 'no_intervention');
      });

      it('reports incomparable and refuses to splice scores across rubric versions', () => {
        const assessment = resolveAttribution({
          programId: 'prog-evolve-video-skill',
          cycle: 1,
          measurement: assessMeasurementJoin(validMeasurementInput()),
          comparability: assessRubricComparability({
            frozenCohortRef: COHORT,
            previousRubricRef: rubricRef('v3'),
            currentRubricRef: rubricRef('v4'),
          }),
          candidates: [candidate('execution', true)],
        });
        assert.equal(assessment.verdict, 'incomparable');
        assert.equal(assessment.primaryLayer, undefined);
        assert.equal(assessment.disposition, 'no_intervention');
      });
    });
  });
});
