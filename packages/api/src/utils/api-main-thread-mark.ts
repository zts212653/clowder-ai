import { markApiMainThread } from './cli-process-legacy-start.js';

/**
 * Side-effect module: the API entry imports it FIRST, so ES module evaluation order marks the API main thread
 * before any other module in the graph can read a process snapshot. Workers and separate process entries never
 * import it, so they keep the blocking legacy reread. See cli-process-legacy-start.ts.
 */
markApiMainThread();
