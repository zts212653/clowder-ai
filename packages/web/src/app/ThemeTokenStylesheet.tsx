/* eslint-disable @next/next/no-css-tags -- the app stylesheets are served at their content-addressed URLs. */
import vendorStylesheets from '@/generated/vendor-stylesheets.json';

/**
 * The embedded document pages sit outside the classic shell, which is what links the app stylesheets.
 * Theme tokens alone give their controls the product colours (a primary action is invisible without them).
 */
export function ThemeTokenStylesheet() {
  return vendorStylesheets
    .filter((href) => href.includes('/theme-tokens.'))
    .map((href) => <link key={href} rel="stylesheet" href={href} />);
}
