import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectAgyNativeTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import { summarizeAgyStreamJsonTurn } from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';

const model = 'gemini-3.8-flash-high';

function toolStep(index, toolName, parameters, error) {
  return {
    event: 'step_update',
    step_update: {
      conversation_id: 'work-session',
      step_index: index,
      step_type: 'tool',
      state: error ? 'ERROR' : 'DONE',
      tool_name: toolName,
      tool_info: { parameters, ...(error ? { error: { message: error } } : { output: 'success' }) },
    },
  };
}

for (const scenario of [
  {
    name: 'a failing test followed by its repair',
    tool: 'run_command',
    parameters: { CommandLine: 'node --test task.test.mjs', Cwd: '/project' },
    error: 'exit status 1',
    grants: [],
    tools: ['run_command'],
  },
  {
    name: 'a recoverable MCP argument error followed by a corrected read',
    tool: 'call_mcp_tool',
    parameters: {
      ServerName: 'cat-cafe-memory',
      ToolName: 'cat_cafe_search_evidence',
      Arguments: { query: 'known topic' },
    },
    error: 'Invalid request: query is required',
    grants: ['cat-cafe-memory/cat_cafe_search_evidence'],
    tools: [],
  },
]) {
  test(`Native preserves ${scenario.name} as tool history and delivers the final`, () => {
    const finalText = 'The first attempt failed; I corrected it and the second attempt succeeded.';
    const turn = summarizeAgyStreamJsonTurn(
      [
        toolStep(1, scenario.tool, scenario.parameters, scenario.error),
        toolStep(2, scenario.tool, scenario.parameters),
        { event: 'result', result: { conversation_id: 'work-session', status: 'SUCCESS', response: finalText } },
      ].map((frame) => JSON.stringify(frame)),
    );
    const messages = projectAgyNativeTurn(
      'gemini38',
      { provider: 'google', model },
      {
        sessionId: 'work-session',
        turn,
        transportError: null,
      },
      false,
      scenario.tool === 'call_mcp_tool' ? ['call_mcp_tool'] : scenario.tools,
    );
    assert.equal(messages.find((message) => message.type === 'text')?.content, finalText);
    assert.deepEqual(
      messages.filter((message) => message.type === 'tool_result').map((message) => message.toolResultStatus),
      ['error', 'ok'],
    );
    assert.equal(messages.at(-1).errorCode, undefined, 'a handled tool error must not be promoted to carrier failure');
  });
}
