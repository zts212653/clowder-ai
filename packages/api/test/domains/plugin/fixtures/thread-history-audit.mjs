export default {
  create() {
    return {
      async start(host) {
        return {
          actions: {
            'audit.invocationBinding': (id) => host.threads.invocationBinding(id),
            'audit.activeInvocation': () => host.threads.activeInvocation(),
            async 'audit.readOwnerTimeline'(threadId) {
              const result = await host.threads.history(threadId, { kind: 'forward', limit: 32 });
              return {
                kind: result.kind,
                matches: result.scanned.map(({ id, cursor, message }) => ({
                  id,
                  cursor,
                  readable: message !== null,
                })),
                complete: !result.scanIncomplete,
              };
            },
          },
          async stop() {},
        };
      },
    };
  },
};
