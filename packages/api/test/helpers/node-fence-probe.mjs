process.stdout.write(
  `${JSON.stringify({ execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null })}\n`,
);
process.exit(0);
