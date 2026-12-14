export default {
  create() {
    return {
      async start(host) {
        return {
          actions: {
            async read(ref) {
              const witness = await host.messaging.beginPublishedSnapshot([ref]);
              const content = witness ? await host.messaging.readPublished(ref) : null;
              const current = !!witness && (await host.messaging.finishPublishedSnapshot(witness.snapshotId));
              return { content: current ? content : null, current };
            },
            async begin(ref) {
              return host.messaging.beginPublishedSnapshot([ref]);
            },
            async finish(id) {
              return host.messaging.finishPublishedSnapshot(id);
            },
          },
          async stop() {},
        };
      },
    };
  },
};
