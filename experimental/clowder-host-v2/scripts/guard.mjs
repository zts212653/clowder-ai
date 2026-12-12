import { parse } from 'acorn';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname, sep } from 'node:path';
import { isBuiltin } from 'node:module';
import { pathToFileURL } from 'node:url';

export function guard(dir = 'src/kernel') {
  const root = resolve(dir);
  const files = readdirSync(root, {recursive:true}).filter(file => /\.(?:[cm]?js|ts)$/.test(file));
  if (!files.length) throw Error('empty kernel');
  for (const file of files) {
    const path = resolve(root,file);
    const tree = parse(readFileSync(path,'utf8'), {ecmaVersion:'latest',sourceType:'module'});
    function visit(node) {
      if (node === null || typeof node !== 'object') return;
      const load = node.type === 'CallExpression' && ['require','createRequire'].includes(node.callee.name);
      if (load || node.type === 'ImportExpression' || node.type === 'ImportDeclaration' ||
        (node.type?.startsWith('Export') && node.source)) {
        const target = (load ? node.arguments[0] : node.source)?.value;
        const allowed = typeof target === 'string' && (isBuiltin(target) ||
          (target.startsWith('.') && !/[%?#]/.test(target) &&
            resolve(dirname(path),target).startsWith(root + sep)));
        if (!allowed) throw Error('kernel dependency violation: '+file+':'+node.start+' -> '+(target ?? 'computed'));
      }
      Object.values(node).forEach(value => Array.isArray(value) ? value.forEach(visit) : visit(value));
    }
    visit(tree);
  }
  return files;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log('Kernel checked',guard());
