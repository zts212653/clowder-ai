// Protocol fixture for the real SDK. The transcript is synthetic and stays in the admitted private profile.
if (process.argv.includes('--version')) {
  console.log('2.1.338 (Claude Code)');
} else {
  const assert = require('node:assert/strict');
  const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const readline = require('node:readline');
  const session = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
  const resume = process.argv.some((arg) => arg.startsWith('--resume='));
  let systemPrompt;
  const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const event = JSON.parse(line);
    if (event.type === 'control_request') {
      if (event.request.subtype === 'initialize') {
        assert.equal(event.request.systemPromptSnapshot, false);
        systemPrompt = event.request.systemPrompt;
      }
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: event.request_id,
          response: {
            commands: [],
            models: [{ value: 'claude-fixture', displayName: 'Fixture', description: 'Protocol fixture' }],
            account: {},
            output_style: 'default',
          },
        },
      });
    } else if (event.type === 'user') {
      const prompt = event.message?.content?.[0]?.text;
      const diagnostics = prompt === 'fixture-stderr' || prompt === 'fixture-stderr-window';
      appendFileSync(join(__dirname, 'claude-fixture-calls.jsonl'), JSON.stringify({ resume, diagnostics }) + '\n');
      if (diagnostics) {
        assert.deepEqual(systemPrompt, ['external fixture identity']);
        const body =
          prompt === 'fixture-stderr'
            ? 'error: provider initialization failed\n'
            : `sk-${'a'.repeat(40)} ${'x'.repeat(32 * 1024 - 32)}\n`;
        process.stderr.write(body, () => process.exit(1));
        return;
      }
      assert.deepEqual(systemPrompt, [resume ? 'resumed fixture identity' : 'first fixture identity']);
      if (!resume) {
        const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
        mkdirSync(project, { recursive: true });
        writeFileSync(join(project, session + '.jsonl'), JSON.stringify({ type: 'user', sessionId: session }) + '\n');
      }
      send({ type: 'system', subtype: 'init', session_id: session, model: 'fixture', tools: [] });
      send({ type: 'system', subtype: 'session_state_changed', state: 'running', session_id: session });
      send({
        type: 'assistant',
        session_id: session,
        message: {
          id: 'external-fixture',
          role: 'assistant',
          content: [{ type: 'text', text: 'external-runtime-used' }],
        },
      });
      send({
        type: 'result',
        subtype: 'success',
        session_id: session,
        result: 'external-runtime-used',
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 0,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        user_message_uuids: [event.uuid],
        queued_turn_count: 0,
      });
      send({ type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: session });
    }
  });
}
