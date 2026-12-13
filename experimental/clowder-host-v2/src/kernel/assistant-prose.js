// Never use this derived text for routing. Parse the original response only.
// Match only a trailing directive, including its prefixes during streaming or cancellation.
export function assistantProse(text, incomplete = false, hideStandalone = false) {
  if (!text?.includes('<')) return text;
  const raw = text.trimEnd();
  const tag = '<council>';
  const close = '</council>';
  const open = raw.lastIndexOf(tag);
  const closed = raw.endsWith(close);
  // A closing tag also starts with '<'. Keep using the opener until the tail ends.
  const payload = open >= 0 && (closed || open > raw.lastIndexOf(close)) &&
    raw.slice(open + tag.length).trimStart().startsWith('{');
  const start = payload ? open : raw.lastIndexOf('<');
  const tail = raw.slice(start);
  if (!payload && (!tag.startsWith(tail) || (!incomplete && (!tail.startsWith('<coun') || tail === tag)))) return text;
  const body = raw.slice(0, start);
  if (body.match(/^ *(?:~{3,}|\x60{3,})/gm)?.length % 2) return text;
  if (closed) {
    try {
      const { action } = JSON.parse(tail.slice(tag.length, -close.length));
      if (typeof action !== 'string' || !action.trim()) return text;
    } catch {
      return text;
    }
  } else if (payload && !incomplete) {
    // An unfinished action can be truncated by the provider. Ordinary JSON and
    // explanations after the object must remain part of the completed answer.
    const value = tail.slice(tag.length);
    if (!/"action"\s*:/.test(value) || /\}\s*[^<~\s}]/u.test(value)) return text;
  }
  const line = body.slice(body.lastIndexOf('\n') + 1);
  if (/^ {0,3}$/.test(line)) return hideStandalone ? body.trimEnd() : text;
  // Do not reinterpret quotations, examples or code as an attached directive.
  if (!/(?:[。！？.!?…][ \t]*|[^\s:：])$/u.test(line) || /^(?: {4}| *[>\t])/.test(line) ||
    line.match(/\x60+/g)?.length % 2 || line.match(/"/g)?.length % 2 ||
    /(?:^|[\s:：])'[^']*$|[“‘「『][^“”‘’「」『』]*$/u.test(line)) return text;
  return body.trimEnd();
}
