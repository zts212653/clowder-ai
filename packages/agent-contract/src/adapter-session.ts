import { z } from 'zod';
import { agentAdapterCompactionSchema, agentAdapterExtendedEvents } from './adapter-session-events.js';

const nativeId = z
  .string()
  .min(1)
  .max(512)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Native identifiers cannot contain control characters.
  .regex(/^[^\s\x00-\x1f]+$/);
const runtimeModel = nativeId
  .refine((value) => !/[\u007f-\u009f]/.test(value), {
    message: 'Runtime model must not contain control characters',
  })
  .refine((value) => value.toLowerCase() !== 'unknown', {
    message: 'Runtime model must not be an unknown placeholder',
  });
const message = z.string().max(8_192);

const continuityEvidence = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('started'), runtimeSessionId: nativeId }),
  z.strictObject({ kind: z.literal('resumed'), requestedRuntimeSessionId: nativeId, runtimeSessionId: nativeId }),
  z.strictObject({ kind: z.literal('replaced'), requestedRuntimeSessionId: nativeId, runtimeSessionId: nativeId }),
  z.strictObject({ kind: z.literal('mismatched'), requestedRuntimeSessionId: nativeId, runtimeSessionId: nativeId }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.enum(['carrier_unsupported', 'signal_unavailable', 'binding_mismatch']),
  }),
]);

export const agentAdapterContinuitySchema = z.strictObject({
  evidence: continuityEvidence,
  compactions: z.array(agentAdapterCompactionSchema).max(128).optional(),
});

export const agentAdapterOpenResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    inputAvailable: z.boolean().optional(),
    binding: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('bound'), nativeSessionId: nativeId }),
      z.strictObject({ state: z.literal('pending_first_input') }),
    ]),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['resume_unavailable', 'session_busy', 'failed']),
    reason: message,
    identityStatus: z.enum(['stale', 'unverifiable']).optional(),
  }),
]);

const toolId = z.string().min(1).max(512);
const tokenCount = z.number().int().nonnegative().optional();
const adapterUsage = z.strictObject({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  totalTokens: tokenCount,
  cacheReadTokens: tokenCount,
  cacheCreationTokens: tokenCount,
  cacheCreation5mTokens: tokenCount,
  cacheCreation1hTokens: tokenCount,
  lastTurnInputTokens: tokenCount,
  contextUsedTokens: tokenCount,
  contextWindowSize: tokenCount,
  durationMs: z.number().finite().nonnegative().optional(),
  durationApiMs: z.number().finite().nonnegative().optional(),
  numTurns: tokenCount,
  costUsd: z.number().nonnegative().optional(),
  costEstimated: z.boolean().optional(),
});
const nativeTurnEvidence = z.union([
  z.strictObject({
    nativeSessionId: nativeId,
    failure: z.strictObject({
      reasonCode: z
        .enum([
          'upstream_policy_reject',
          'model_not_found',
          'auth_failed',
          'server_overloaded',
          'quota_exceeded',
          'upstream_service_error',
          'network_error',
          'context_window_exceeded',
          'stream_disconnected',
        ])
        .optional(),
      upstreamRequestId: z
        .string()
        .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i)
        .optional(),
    }),
  }),
  z.strictObject({
    nativeSessionId: nativeId,
    runtimeModel,
  }),
  z.strictObject({
    nativeSessionId: nativeId,
    servedModel: z.strictObject({
      provider: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
      carrier: z.enum(['exec', 'app_server']),
      eventType: z.enum(['response.created', 'response.completed']),
      servedModel: nativeId,
      servedResponseId: nativeId,
      servedModelSource: z.enum(['sse_response_object', 'ws_response_object']),
      upstreamTurnStateLength: z.number().int().nonnegative().optional(),
      upstreamSafetyBufferingFasterModel: nativeId.optional(),
      upstreamSafetyBuffering: z.boolean().optional(),
    }),
  }),
]);

export const agentAdapterEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('native_bound'), nativeSessionId: nativeId }),
  z.strictObject({
    type: z.literal('output'),
    text: z.string(),
    textMode: z.enum(['append', 'replace']).default('append'),
    message: z
      .strictObject({
        nativeId: nativeId.max(256),
        nativeTurnId: nativeId.max(256),
        channel: z.enum(['final', 'commentary', 'unknown']),
        complete: z.boolean(),
        textMode: z.enum(['append', 'replace']),
        displayPrefixLength: z.literal(2).optional(),
        removedSignatureSuffix: z.string().min(1).max(512).optional(),
      })
      .optional(),
  }),
  z.strictObject({ type: z.literal('status'), detail: message }),
  z.strictObject({ type: z.literal('tool_call'), callId: toolId, name: toolId, input: z.unknown().optional() }),
  z.strictObject({
    type: z.literal('tool_result'),
    callId: toolId,
    status: z.enum(['ok', 'error', 'unknown']),
    output: z.unknown().optional(),
    errorCode: z.enum(['user_rejected', 'confirmation_unavailable']).optional(),
  }),
  z.strictObject({ type: z.literal('error'), code: toolId, message, disposition: z.enum(['transient', 'terminal']) }),
  z.strictObject({
    type: z.literal('done'),
    outcome: z.enum(['completed', 'cancelled', 'failed']),
    errorCode: toolId.optional(),
    messageUsage: adapterUsage.optional(),
    nativeTurnEvidence: nativeTurnEvidence.optional(),
    signature: z
      .strictObject({
        text: z.string().min(1).max(512),
        basis: z.enum(['runtime_canonical', 'provider_observed_fallback']),
      })
      .optional(),
  }),
]);

export const agentAdapterV2EventSchema = z.discriminatedUnion('type', [
  ...agentAdapterEventSchema.options,
  z.strictObject({ type: z.literal('provider_summary'), text: z.string() }),
  z.strictObject({ type: z.literal('input_read'), deliveryId: toolId }),
  z.strictObject({ type: z.literal('input_completion'), deliveryId: toolId, completed: z.boolean() }),
  ...agentAdapterExtendedEvents,
]);

export const agentAdapterInputResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['accepted', 'unsupported', 'turn_ended', 'unknown']) }),
  z.strictObject({ status: z.literal('rejected'), reason: z.enum(['invalid_input', 'provider_rejected']) }),
]);

export const agentAdapterInputInspectionSchema = z.enum(['accepted', 'not_accepted', 'unknown']);

export const agentAdapterCancelResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: z.enum(['unsupported', 'turn_ended', 'failed']) }),
]);

export const agentAdapterReleaseResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  // Unsupported means the adapter did not change the existing binding.
  z.strictObject({ ok: z.literal(false), code: z.enum(['unsupported', 'failed']), reason: message }),
]);
