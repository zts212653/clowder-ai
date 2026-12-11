export function nativeOutput({
  text,
  itemId,
  channel,
  complete = true,
  prefix = false,
  catId = 'codex',
  runtimeSessionId = 'native',
  turnId = 'turn',
}) {
  return {
    type: 'text',
    catId,
    content: (prefix ? '\n\n' : '') + text,
    textMode: 'append',
    timestamp: 1,
    outputMessage: {
      provider: 'codex',
      runtimeSessionId,
      turnId,
      nativeId: itemId,
      channel,
      complete,
      textMode: complete ? 'replace' : 'append',
      ...(prefix ? { displayPrefixLength: 2 } : {}),
    },
  };
}

export function finalizedSignature({ text, catId = 'codex', basis = 'runtime_canonical' }) {
  return {
    type: 'text',
    catId,
    content: '\n\n' + text,
    timestamp: 5,
    hostOutput: { v: 1, kind: 'cat_signature', producer: 'codex_stream_finalizer', role: 'answer_suffix', basis },
  };
}
