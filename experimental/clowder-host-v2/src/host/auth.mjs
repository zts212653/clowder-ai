import { createHash, randomBytes, randomUUID } from 'node:crypto';
const hex = () => randomBytes(32).toString('hex');
const sha = value => createHash('sha256').update(value).digest('hex');
const deny = () => {throw Object.assign(Error('未授权或授权已失效'),{status:403})};

// These short-lived transport credentials cannot outlive the owning Host.
// The kernel checks the identity's current ledger rights on every operation.
export function identities(port,kernel) {
  const key = 'v2_' + port;
  const grants = new Map();
  const cookie = new RegExp('(?:^|; *)'+key+'=([a-f0-9]{64})(?:;|$)');
  function authenticate(req,res,scope) {
    const header = req.headers.authorization;
    if (header !== undefined) {
      const grant = grants.get(sha(header));
      if (!grant || grant.until <= Date.now() || grant.scope !== scope) deny();
      return grant;
    }
    if (scope === 'tools.call') deny();
    let secret = req.headers.cookie?.match(cookie)?.[1];
    if (!secret) {
      secret = hex();
      res.setHeader('Set-Cookie',key+'='+secret+'; Path=/; SameSite=Strict; HttpOnly; Max-Age=2592000');
    }
    return { userId:sha(secret) };
  }
  function delegate(userId,input) {
    for (const [key,grant] of grants) if (grant.until <= Date.now()) grants.delete(key);
    if (input.revoke) {
      const entry = [...grants].find(([,g]) => g.userId === userId && g.id === input.revoke);
      if (!entry) deny();
      grants.delete(entry[0]);
      return {revoked:true};
    }
    const {scope,threadId,memberId} = input;
    if (!['command','projection','tools.call'].includes(scope)) deny();
    if (scope === 'tools.call') {
      const thread = kernel.snapshot(userId,threadId,'write');
      if (!thread.members.some(m => m.id === memberId && m.carrier === 'mcp')) deny();
    }
    const token = hex();
    const grant = {id:randomUUID(),userId,scope,until:Date.now()+300_000,threadId,memberId};
    grants.set(sha('Bearer '+token),grant);
    return {token,id:grant.id,scope,until:grant.until};
  }
  return { authenticate,delegate };
}
