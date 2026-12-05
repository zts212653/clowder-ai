import { rmSync } from 'node:fs';
import { PiAcpEvents } from './pi-acp-events.js';
import { PiDiagnosticError, type PiRecord, PiRpcProcess, PiRpcRequestRejectedError, record } from './pi-rpc-process.js';
import { piSessionLaunch } from './pi-session-launch.js';
import { piMcpExtension } from './pi-session-mcp.js';
import { assertPiNativeIdentity, type PiSessionSlot } from './pi-session-store.js';

type Option = { value: string; name: string };
/** ACP image blocks and Pi ImageContent are field-compatible; only these three fields cross the bridge. */
type PiImageContent = { type: 'image'; data: string; mimeType: string };
function isUnknownModelPart(value: string): boolean {
  return value.trim().toLowerCase() === 'unknown';
}
/**
 * Fail closed: send images only when the catalog positively declares image input.
 * A missing or malformed `input` must not reach Pi's transport, which throws for
 * text-only models and would mark the whole session unavailable instead of
 * dropping the image.
 */
function acceptsImageInput(model: unknown): boolean {
  const input = record(model).input;
  return Array.isArray(input) && input.includes('image');
}
function imageOmissionNotice(count: number, model: unknown): string {
  const modelName = typeof record(model).name === 'string' ? record(model).name : 'the selected model';
  return `[${count} image attachment(s) were not sent: ${modelName} does not accept image input. Ask the user to switch to a vision-capable model to share images.]`;
}
function splitPromptBlocks(blocks: unknown): { texts: string[]; images: PiImageContent[] } {
  if (!Array.isArray(blocks)) throw new Error('The Pi bridge accepts text and image prompts only');
  const texts: string[] = [];
  const images: PiImageContent[] = [];
  for (const block of blocks) {
    const value = record(block);
    if (value.type === 'text' && typeof value.text === 'string') texts.push(value.text);
    else if (value.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string')
      images.push({ type: 'image', data: value.data, mimeType: value.mimeType });
    else throw new Error('The Pi bridge accepts text and image prompts only');
  }
  return { texts, images };
}
function modelOption(value: unknown): Option | undefined {
  const model = record(value);
  return typeof model.provider === 'string' &&
    typeof model.id === 'string' &&
    model.provider.trim() !== '' &&
    model.id.trim() !== '' &&
    !isUnknownModelPart(model.provider) &&
    !isUnknownModelPart(model.id)
    ? {
        value: JSON.stringify([model.provider, model.id]),
        name: typeof model.name === 'string' ? model.name : `${model.provider}/${model.id}`,
      }
    : undefined;
}

export class PiAcpSession {
  get id(): string {
    return this.slot.id;
  }
  private readonly rpc: PiRpcProcess;
  private readonly directory?: string;
  private active?: { done: Promise<string>; cancel: () => void };
  private models: Option[] = [];
  private currentModel?: string;
  private thinking: string[] = [];
  private currentThinking?: string;
  private unavailable = false;
  get available(): boolean {
    return !this.unavailable;
  }

  constructor(
    command: string,
    args: string[],
    cwd: string,
    servers: unknown,
    private readonly update: (value: PiRecord) => void,
    readonly slot: PiSessionSlot,
  ) {
    const extension = piMcpExtension(slot.id, servers);
    this.directory = extension.directory;
    try {
      const sessionArgs = slot.file ? ['--session', slot.file] : ['--session-id', slot.id];
      const launch = piSessionLaunch(
        command,
        [...args, '--mode', 'rpc', '--session-dir', slot.directory, ...sessionArgs, ...extension.args],
        slot,
      );
      this.rpc = new PiRpcProcess(launch.command, launch.args, cwd);
      this.rpc.onEvent((event) => {
        if (event.type === '__exit') this.unavailable = true;
      });
    } catch (error) {
      if (this.directory) rmSync(this.directory, { recursive: true, force: true });
      throw error;
    }
  }

  async describe(): Promise<PiRecord> {
    this.ensureAvailable();
    const [state, catalog, thinking] = await Promise.all([
      this.rpc.request('get_state'),
      this.rpc.request('get_available_models'),
      this.rpc.request('get_available_thinking_levels'),
    ]);
    assertPiNativeIdentity(this.slot, state);
    const models = (Array.isArray(catalog.models) ? catalog.models : []).flatMap((value) => modelOption(value) ?? []);
    this.models = [...new Map(models.map((model) => [model.value, model])).values()];
    const currentModel = modelOption(state.model)?.value;
    // Pi reports unknown/unknown before a provider is selected. Do not expose
    // that sentinel as an ACP option: it cannot be selected or matched.
    this.currentModel =
      currentModel && this.models.some((model) => model.value === currentModel) ? currentModel : undefined;
    this.thinking = (Array.isArray(thinking.levels) ? thinking.levels : []).filter(
      (value): value is string => typeof value === 'string',
    );
    this.currentThinking = typeof state.thinkingLevel === 'string' ? state.thinkingLevel : undefined;
    return {
      sessionId: this.id,
      configOptions: [
        ...(this.currentModel
          ? [
              {
                id: 'model',
                name: 'Pi model',
                category: 'model',
                type: 'select',
                currentValue: this.currentModel,
                options: this.models,
              },
            ]
          : []),
        ...(this.currentThinking && this.thinking.length
          ? [
              {
                id: 'thought_level',
                name: 'Thinking',
                category: 'thought_level',
                type: 'select',
                currentValue: this.currentThinking,
                options: this.thinking.map((value) => ({ value, name: value })),
              },
            ]
          : []),
      ],
    };
  }

  async setOption(id: unknown, value: unknown): Promise<PiRecord> {
    this.ensureAvailable();
    if (this.active) throw new Error('Pi is still completing the previous prompt');
    if (id === 'model' && typeof value === 'string' && this.models.some((model) => model.value === value)) {
      const [provider, modelId] = JSON.parse(value) as string[];
      // Official RPC set_model calls session.setModel with persist=false (the default).
      await this.rpc.request('set_model', { provider, modelId });
    } else if (id === 'thought_level' && typeof value === 'string' && this.thinking.includes(value)) {
      await this.rpc.request('set_thinking_level', { level: value });
    } else throw new Error('Pi did not advertise the requested configuration value');
    return this.describe();
  }

  async prompt(blocks: unknown): Promise<PiRecord> {
    this.ensureAvailable();
    if (this.active) throw new Error('Pi is still completing the previous prompt');
    const state = await this.verifyIdentity();
    if (this.active) throw new Error('Pi is still completing the previous prompt');
    const { texts, images } = splitPromptBlocks(blocks);
    // The bridge can transport images, but the selected Pi model may still be
    // text-only or undeclared. Do not fail the whole turn: keep the text and
    // tell the model (and through it the user) that the attachments were omitted.
    const sendImages = acceptsImageInput(state.model) ? images : [];
    const message = [
      ...texts,
      ...(sendImages.length < images.length
        ? [imageOmissionNotice(images.length - sendImages.length, state.model)]
        : []),
    ].join('\n');
    let cancelled = false,
      finished = false,
      definitivelyIdle = false;
    let complete: (reason: string) => void = () => {},
      fail: (error: Error) => void = () => {};
    const done = new Promise<string>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    const events = new PiAcpEvents((update) => this.update({ sessionId: this.id, update }));
    const unsubscribe = this.rpc.onEvent((event) => {
      events.accept(event);
      if (event.type === '__exit') {
        fail(event.error as Error);
      }
      if (event.type === 'agent_settled') {
        finished = true;
        if (cancelled || event.aborted === true) complete('cancelled');
        else if (events.failure) fail(events.failure);
        else if (!events.completedAssistant)
          fail(
            new PiDiagnosticError('Pi settled without a completed assistant response', this.rpc.diagnosticContext()),
          );
        else if (!events.hasResponseOutput)
          fail(
            new PiDiagnosticError(
              'Pi settled without usable assistant text or tool calls',
              this.rpc.diagnosticContext(),
            ),
          );
        else complete('end_turn');
      }
    });
    // Install the terminal listener before sending prompt: a fast provider may settle before admission.
    this.active = {
      done,
      cancel: () => {
        cancelled = true;
      },
    };
    try {
      const accepted = await Promise.race([
        this.rpc.request('prompt', { message, ...(sendImages.length ? { images: sendImages } : {}) }),
        done.then((stopReason) => ({ stopReason })),
      ]);
      if ('stopReason' in accepted) return await this.completedTurn(String(accepted.stopReason), events);
      if (accepted.disposition === 'handled' && !finished) {
        definitivelyIdle = true;
        throw new Error('Pi handled this command without starting a model task; send a plain task prompt');
      }
      return await this.completedTurn(await done, events);
    } catch (error) {
      if (!finished && !definitivelyIdle && !(error instanceof PiRpcRequestRejectedError)) {
        this.unavailable = true;
        await this.rpc.close();
      }
      if (cancelled) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      unsubscribe();
      this.active = undefined;
    }
  }

  async cancel(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.cancel();
    try {
      await this.rpc.request('abort', {}, 3_000);
    } catch {
      await this.close();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stopped = await Promise.race([
        active.done.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 3_000);
        }),
      ]);
      if (!stopped) await this.close();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.unavailable = true;
    await this.rpc.close();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }

  private ensureAvailable(): void {
    if (this.unavailable) throw new Error('Pi 会话已结束，请新建会话；已有聊天记录仍保留。');
  }

  private async verifyIdentity(): Promise<PiRecord> {
    const state = await this.rpc.request('get_state');
    try {
      assertPiNativeIdentity(this.slot, state);
    } catch (error) {
      this.unavailable = true;
      await this.rpc.close();
      throw error;
    }
    return state;
  }

  private async completedTurn(stopReason: string, events: PiAcpEvents): Promise<PiRecord> {
    if (stopReason !== 'cancelled') await this.verifyIdentity();
    return { stopReason, _meta: { pi: events.summary() } };
  }
}
