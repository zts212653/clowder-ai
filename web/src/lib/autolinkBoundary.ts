/**
 * Pure RFC 3986 ASCII boundary helpers for bare `http://`, `https://`, and `www.` autolinks.
 * Shared by both Markdown tokenization (`remarkAutolinkBoundary`) and Composer live highlighting.
 */

export function isAutolinkUrlBoundary(code: number | null): boolean {
  if (code === null || code <= 32 || code >= 127) return true;
  return code === 60 || code === 62 || code === 96;
}

export function isAutolinkTrailPunctuation(code: number | null): boolean {
  return (
    code === 33 || // !
    code === 34 || // "
    code === 39 || // '
    code === 41 || // )
    code === 42 || // *
    code === 44 || // ,
    code === 46 || // .
    code === 58 || // :
    code === 59 || // ;
    code === 63 || // ?
    code === 95 || // _
    code === 126 // ~
  );
}

export function trimAutolinkTrailingPunctuation(raw: string): [string, string] {
  let end = raw.length;
  while (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (isAutolinkTrailPunctuation(code) || code === 93) {
      // Preserve balanced `)` belonging to the URL (e.g. `https://en.wikipedia.org/wiki/Foo_(bar)`).
      if (code === 41) {
        let openCount = 0;
        let closeCount = 0;
        for (let i = 0; i < end; i++) {
          const c = raw.charCodeAt(i);
          if (c === 40) openCount++;
          else if (c === 41) closeCount++;
        }
        if (closeCount <= openCount) break;
      }
      // Strip trailing `&entity;` as a whole if ending with `;`.
      if (code === 59) {
        const entityMatch = raw.slice(0, end).match(/&[A-Za-z]+;$/);
        if (entityMatch) {
          end -= entityMatch[0].length;
          continue;
        }
      }
      end--;
      continue;
    }
    break;
  }
  return [raw.slice(0, end), raw.slice(end)];
}
