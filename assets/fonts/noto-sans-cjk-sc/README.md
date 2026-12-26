# Bundled cover font

Noto Sans CJK SC Regular, version 2.004, unmodified OpenType font.

- Upstream: [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk).
- Verified 2026-10-12 against commit `f8d157532fbfaeda587e826d4cd5b21a49186f7c`.
- [Exact font source](https://github.com/notofonts/noto-cjk/blob/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf).
- [Exact license source](https://github.com/notofonts/noto-cjk/blob/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/LICENSE); complete license preserved as [OFL.txt](OFL.txt).
- Font bytes: 16,437,364; SHA-256: `2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b`.

SIL Open Font License 1.1 permits use and bundling with software under its conditions. This unmodified file retains its upstream name. The font must travel with its license; it is not sold on its own. Rendered covers are documents, not a redistribution of the font software.

Only this directory is configured as a Fontconfig font directory. The one-shot cover renderer verifies the exact bytes, checks every code point against its Unicode cmap, passes the exact font file and disables Pango fallback. Missing glyphs reject the composition. It does not install a font globally, depend on Windows fonts, accept caller-selected fonts, or silently replace uncommon characters with boxes. This font does not cover every Chinese extension character or emoji.

`fonts.conf` is our minimal local configuration, not an upstream font modification. Fontconfig requires a cache destination and otherwise silently falls back to a compiled default; our host assigns each render its own temporary cache and removes it after the child exits, including cancellation. Native libraries can write this cache despite Node fs permissions, so those permissions are not an OS sandbox. The app directory and global font installation are not cache destinations.

Rendering uses the project's pinned Sharp runtime. The composition manifest records native text library versions; byte-for-byte replay is verified within that runtime, not promised across arbitrary operating systems or future library versions.
