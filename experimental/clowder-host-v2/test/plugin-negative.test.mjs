import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import test from 'node:test';

test('F01/F05/F06 controls fail on false readiness, wrong stop order and mutable package identity',t=>{
  // Keep the copy in this checkout so native resolution finds the same locked dependencies.
  mkdirSync('.tmp',{recursive:true});
  const dir=mkdtempSync(resolve('.tmp/negative-plugins-'));
  const plugins=join(dir,'src/plugins');
  cpSync(resolve('src/plugins'),plugins,{recursive:true});
  mkdirSync(join(dir,'test'));
  copyFileSync('test/plugin-faults.test.mjs',join(dir,'test/plugin-faults.test.mjs'));
  for(const [name,before,after] of [
    ['activate.mjs',"state.status === 'ready' && !state.requiresSetup","state.reason === 'detect timeout' || state.status === 'ready'"],
    ['index.mjs','return [...ids].reverse();','return [...ids];'],
    ['index.mjs','if (index >= 0 && record.versions[index].sha256 !== sha256)','if (false)']
  ]){
    const path=join(plugins,name);
    const text=readFileSync(path,'utf8');
    assert.equal(text.split(before).length,2,'Injection target '+before);
    writeFileSync(path,text.replace(before,after));
  }
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern=^F(01|05 missing|06)','test/plugin-faults.test.mjs'],
    {cwd:dir,windowsHide:true,env,encoding:'utf8'});
  const raw=join(dir,'injections.tap');
  writeFileSync(raw,result.stdout);
  t.diagnostic('mutant PID '+result.pid+' evidence '+raw);
  assert.equal(result.status,1,result.stderr);
  assert.doesNotMatch(result.stdout,/TypeError|SyntaxError|ReferenceError|MODULE_NOT_FOUND/);
  const blocks=result.stdout.split('# Subtest: ').slice(1);
  for(const [code,symptom] of [['F01',/\+\s+true/],['F05',/\+\s+'a'/],['F06',/Missing expected rejection/]]){
    const block=blocks.find(b=>b.startsWith(code));
    assert.ok(block,code);
    assert.match(block,/not ok \d+/);
    assert.match(block,/ERR_ASSERTION/);
    assert.match(block,symptom);
  }
});
