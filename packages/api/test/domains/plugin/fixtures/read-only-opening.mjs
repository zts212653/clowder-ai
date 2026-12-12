export default {
  create() {
    return {
      async start(host) {
        return {
          actions: {
            async opening(_input, caller) {
              let blocked;
              try {
                await host.storage.write('unexpected');
              } catch (error) {
                blocked = error.message;
              }
              return { owner: caller?.userId, thread: caller?.threadId, cat: caller?.catId, blocked };
            },
          },
          async stop() {},
        };
      },
    };
  },
};
