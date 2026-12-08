// Demo data for the settings pages. Each group of pages has its own file; this one puts their answers together.
// Everything here is made up. No account, key or configuration on this machine is read.
import { statSync } from 'node:fs';

// serve.mjs reads this file again when a demo file it watches changes, but Node keeps the first copy of whatever a file
// imports. Importing each part by its modification time picks up edits to the parts as well; they are not on the
// watch list, so after editing one, touch this file to have everything read again.
const PARTS = ['cats', 'accounts', 'skills', 'plugins', 'system', 'advanced'];
const parts = await Promise.all(
  PARTS.map((name) => {
    const file = new URL(`./demo-settings-${name}.mjs`, import.meta.url);
    return import(`${file.href}?at=${statSync(file).mtimeMs}`);
  }),
);

/** Answers a request made by one of the settings pages; undefined when the path is not one of theirs. */
export function createDemoSettings(now, cats, owner) {
  const pages = parts.map((part) => part.pageAnswers(now, cats, owner));
  const answers = Object.assign({}, ...pages.map((page) => page.answers));
  // 路径里带 id 的：[方法, 路径, 回答(匹配, url, body)]
  const patterns = pages.flatMap((page) => page.patterns ?? []);
  return {
    respond(method, path, url, body) {
      const exact = answers[`${method} ${path}`];
      if (exact) return exact(url, body);
      for (const [verb, shape, answer] of patterns) {
        const match = verb === method && path.match(shape);
        if (match) return answer(match, url, body);
      }
      return undefined;
    },
  };
}
