import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, mkdtempSync, readdirSync} from 'node:fs';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {x} from 'tar';
import {parse} from 'yaml';
import assert from 'node:assert/strict';

// Compare every shipped file byte-for-byte with the corresponding export or its build output.
const exportsByPackage={
  'agent-codex-previous':'previous/packages/agent-codex',
  'agent-codex':'packages/agent-codex',
  'agent-codex-compat':'cli-compat-v4/packages/agent-codex',
  'agent-kimi':'kimi-fixed/packages/agent-kimi',
  'paas-easter-egg':'packages/paas-easter-egg',
};
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const report=Object.entries(exportsByPackage).map(([label,folder])=>{
  const receipt=JSON.parse(readFileSync('packages-local/'+label+'.json'));
  const file=join('packages-local',receipt.file);
  assert.equal(digest(file),receipt.sha256);
  const work=mkdtempSync(join(tmpdir(),'audit-package-'));
  x({file,cwd:work,sync:true,strict:true});
  const root=join(work,'package');
  const source=join('.vendor-plugins-src',folder);
  const manifest=parse(readFileSync(join(root,'plugin.yaml'),'utf8'));
  assert.equal(receipt.id,manifest.pluginId);
  assert.equal(receipt.version,manifest.version);
  const files=readdirSync(root,{recursive:true,withFileTypes:true}).filter(d=>!d.isDirectory()).map(entry=>{
    assert.ok(entry.isFile());
    const name=relative(root,join(entry.parentPath,entry.name));
    assert.equal(digest(join(root,name)),digest(join(source,name)),name);
    return name;
  });
  assert.ok(files.includes('plugin.yaml') && files.includes('package.json'));
  return {label,folder,...receipt,contractVersion:manifest.contractVersion,filesChecked:files.length};
});
if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n');
console.table(report.map(({label,version,contractVersion,filesChecked})=>({label,version,contractVersion,filesChecked})));
