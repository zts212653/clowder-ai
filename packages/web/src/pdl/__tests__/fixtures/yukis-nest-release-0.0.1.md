# Imported theme regression fixture

The adjacent ZIP is the immutable Yuki’s Nest release-0.0.1 (development 0.5.17), supplied and approved as the source for Issue #2286 / PR #2312.

SHA256: `74e1d96cd81e06548a699162e130683c8191668e238e7defa5091149dca60372`.

It contains only the theme manifest and its JavaScript/CSS component. Tests load the original manifest and script from this archive to exercise existing imports over the bundled default, including deferred preference recovery. Keeping the frozen script is necessary: substituting today’s bundled script would also substitute its new ownership guards and miss compatibility with already installed packages. Do not regenerate this fixture from the default theme.
