import {writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';

// Provision the isolated test account before installing anything. This grants no
// filesystem or shell access. The packaged client binds this policy to the local pipe.
const [instance]=process.argv.slice(2);
assert.match(instance,/^[\w-]+$/);
const allowed=['clowder_read_skill','paas_easter_egg_get_credential','paas_easter_egg_list_scenarios',
  'paas_easter_egg_sign','paas_easter_egg_start'];
const dir=resolve('.tmp','clients-'+instance,'.codex');
writeFileSync(join(dir,'local-mcp-tools.json'),JSON.stringify(allowed)+'\n',{flag:'wx'});
console.log('Isolated client tool permissions',allowed);
