export default {
  create() {
    return {
      async start(host) {
        const run = async ({ providerIdentity, ...input }) => {
          const { threadId, catId, prompt, instructions, openingContext, sessionId } = input;
          const provider = await host.memberRuns.resolve({ threadId, catId });
          return host.memberRuns.run({
            threadId,
            catId,
            providerIdentity: providerIdentity ?? provider.identity,
            prompt,
            instructions,
            ...(openingContext === undefined ? {} : { openingContext }),
            ...(sessionId === undefined ? {} : { sessionId }),
          });
        };
        return {
          actions: {
            'work.review': run,
            'work.other': run,
            'work.describe': (input) => host.memberRuns.describe(input),
          },
        };
      },
    };
  },
};
