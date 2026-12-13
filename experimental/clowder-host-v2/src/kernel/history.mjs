// Queue contains only pending work. History and the immutable turn intent
// determine which targets have really run and which relay steps never started.
export function projectTurns(turns, messages, pending) {
  const history = Map.groupBy(messages, row => row.turnId);
  const queued = new Set(pending.map(row => row.turnId));
  return turns.map(turn => {
    const rows = history.get(turn.id);
    const responses = new Map(rows.slice(1).map(row => [row.memberId, row]));
    const running = rows.some(row => row.status === 'running');
    const requested = JSON.parse(turn.targets);
    const targets = [...new Set([...requested, ...responses.keys()])].map(memberId => {
      const response = responses.get(memberId);
      const status = response?.status ?? (queued.has(turn.id) || running ? 'queued' : 'canceled');
      return { memberId, status, error: response?.error ?? null, responseId: response?.id };
    });
    const states = new Set([...targets, ...rows.slice(1)].map(row => row.status));
    let status = 'failed';
    if (!targets.length) status = 'completed';
    else if (running) status = 'running';
    else if (rows.some(r=>r.status==='backoff')) status='backoff';
    else if (queued.has(turn.id)) status = 'queued';
    else if (states.has('completed')) status = states.size === 1 ? 'completed' : 'partial';
    else if (states.has('interrupted')) status = 'interrupted';
    else if (states.size === 1 && states.has('canceled')) status = 'canceled';
    return { ...turn, text: rows[0].text, relay: Boolean(turn.relay), status, targets };
  });
}

export function htmlArtifacts(text) {
  const blocks = [...text.matchAll(/^`{3,}(?:html|htm)\b[^\r\n]*\r?\n([\s\S]*?)^`{3,}\s*$/gim)]
    .map(match => match[1].trim()).filter(Boolean);
  if (!blocks.length && /^\s*(?:<!doctype html\b|<html\b)/i.test(text)) blocks.push(text.trim());
  return blocks.map(html => ({
    title: html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1].trim() || 'HTML 作品',
    html,
  }));
}
