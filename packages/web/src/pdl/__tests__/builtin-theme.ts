// The built-in theme packages as the host serves them: the same reader as the API, over public/pdl/themes.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { listPackages, readPackage, themeRoots } from '../../../../api/src/domains/console-themes/packages';

const roots = themeRoots(path.join(process.cwd(), '.no-owner-packages'), path.join(process.cwd(), 'public/pdl/themes'));
const reads = new Map<string, Promise<unknown>>();

export const builtinThemes = {
  list: async () => [
    ...(await listPackages(roots)),
    { id: 'test-overlay', name: 'Test overlay', version: '1', contractVersion: '0.4.0', builtin: false },
  ],
  read: (id: string) => {
    if (id === 'test-overlay')
      return Promise.resolve({
        id,
        name: 'Test overlay',
        version: '1',
        contractVersion: '0.4.0',
        pdl: {},
        components: {},
        i18n: {},
        assets: {},
      });
    if (!reads.has(id))
      reads.set(
        id,
        readPackage(roots, id).catch((error: NodeJS.ErrnoException & { status?: number; statusCode?: number }) => {
          // The production package route translates a missing file into HTTP 404.
          if (error.code === 'ENOENT') error.status = 404;
          else if (typeof error.statusCode === 'number') error.status = error.statusCode;
          throw error;
        }),
      );
    return reads.get(id)!;
  },
};

/** The default package's pdl (what the console loads first). */
export function defaultThemePdl() {
  return parse(readFileSync(path.join(roots.builtin, 'default/theme.yaml'), 'utf8')).pdl;
}
