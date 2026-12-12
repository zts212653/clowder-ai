import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const file='src/exec-helper.mjs';
let source=readFileSync(file,'utf8');
function replace(before,after){
  assert.equal(source.split(before).length,2,before);
  source=source.replace(before,()=>after);
}
replace("const key = 'mcp_servers.' + JSON.stringify(name);","const key = 'mcp_servers.' + name;");
replace('  const args = nativeSessionId ?', '  const availableMcp = [];\n  const args = nativeSessionId ?');
replace('        const definition = {',String.raw`        const localBridge = !scoped && server.command === process.execPath &&
          server.args?.[0] === join(dirname(process.execPath), 'src', 'plugins', 'mcp.mjs') &&
          server.args?.[1]?.startsWith('\\\\.\\pipe\\');
        const approved = localBridge && JSON.parse(await readFile(join(profileHome, 'local-mcp-tools.json'), 'utf8')
          .catch(error => { if (error.code === 'ENOENT') return '[]'; throw error; }));
        if (approved?.length) availableMcp.push(name + ': ' + approved.join(', '));
        const definition = {
          ...(approved?.length && { enabled_tools: approved, default_tools_approval_mode: 'approve' }),`);
replace('  child.stdin.end(text);',String.raw`  // The CLI only loads developer_instructions on first bind. Pass the current
  // invocation context on resume, after verifying the frozen user message.
  const mcpCatalog = '本轮协作技能通过独立 MCP 服务器提供，与 Codex 内置技能列表分开。需要时请直接调用，未列出时先用 tool_search 按工具名查找。MCP 工具 ' + availableMcp.join(' / ');
  child.stdin.end(nativeSessionId && launch.accountMode === 'native' && availableMcp.length
    ? [mcpCatalog, launch.instructions, '本轮消息（当前任务以此为准）', text].join('\n\n') : text);`);
writeFileSync(file,source);
