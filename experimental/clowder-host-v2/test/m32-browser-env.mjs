import { mkdirSync,realpathSync } from 'node:fs';
import { join } from 'node:path';

export function browserEnvironment(sandbox) {
  const temp=realpathSync('.tmp');
  // Windows IME caches follow the OS home. Keep them separate from the fresh browser profile.
  const home=join(temp,'m32-ui-os','user');
  const local=join(home,'AppData','Local');
  const roaming=join(home,'AppData','Roaming');
  for(const folder of [local,roaming]) mkdirSync(folder,{recursive:true});
  const env=Object.fromEntries(['SystemRoot','WINDIR','ComSpec','PATH','PATHEXT','LANG'].map(key=>[key,process.env[key]]).filter(([,v])=>v));
  return {...env,USERPROFILE:home,HOME:home,LOCALAPPDATA:local,APPDATA:roaming,TEMP:sandbox,TMP:sandbox,TMPDIR:sandbox};
}
