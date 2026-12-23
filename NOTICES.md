# Third-Party Notices

This repository includes third-party skills, fonts, and icon glyphs. The repository's MIT License covers original Rome OS work only; the materials below retain their original licenses. License files stored next to third-party material are part of that material and must be preserved in redistributions.

## Skill Collections

### Anthropic Skills — Apache License 2.0

- **Used by:** `apps/utility/skills/canvas-design`, `frontend-design`, `mcp-builder`, `skill-creator`, `web-artifacts-builder`, and `webapp-testing`
- **Author:** Anthropic, PBC
- **License:** Apache License 2.0; a `LICENSE.txt` file is included in each skill directory
- **Source:** https://github.com/anthropics/skills

The skills are packaged for Rome and may differ from the current upstream versions.

### SEO & GEO Skills — Apache License 2.0

- **Used by:** `apps/seo/src/skills`, `apps/seo/src/commands`, and associated references
- **Author:** Aaron He Zhu
- **License:** Apache License 2.0; see `apps/seo/LICENSE.txt`
- **Source:** https://github.com/aaron-he-zhu/seo-geo-claude-skills

The source material is adapted to the Rome App package layout.

### Product research skills — MIT

- **Used by:** `apps/competitor-research/src/skills/product-walkthrough`
- **Sources and authors:** [alirezarezvani/claude-skills](https://github.com/alirezarezvani/claude-skills) (Copyright (c) 2025 Alireza Rezvani), [Owl-Listener/designer-skills](https://github.com/Owl-Listener/designer-skills) (Copyright (c) 2026 MC Dean), [rampstackco/claude-skills](https://github.com/rampstackco/claude-skills) (Copyright (c) 2026 RampStack Co.)
- **License:** MIT; the notice is kept in `apps/competitor-research/ATTRIBUTION.md`

The method is adapted and rewritten for this app.

## Fonts

`apps/utility/skills/canvas-design/canvas-fonts/` includes fonts under the SIL Open Font License 1.1. Each font family retains an adjacent `*-OFL.txt` license file with its copyright and reserved-font-name terms.

`apps/settle/src/web/lib/font-data.ts` embeds the latin subset of Instrument Serif (regular and italic, from [`@fontsource/instrument-serif`](https://github.com/fontsource/font-files/tree/main/fonts/google/instrument-serif) 5.3.0) as base64 data URLs, unmodified. Copyright 2022 The Instrument Serif Project Authors (https://github.com/Instrument/instrument-serif), SIL Open Font License 1.1; the license file is kept at `apps/settle/src/web/lib/InstrumentSerif-OFL.txt`.

## Icon Sources

App icons incorporate vector glyphs from the open-source icon sets listed below. Each glyph is delivered through the [Iconify](https://iconify.design) project but is licensed by its original author.

### Solar Icons — CC BY 4.0

- **Used by:** `apps/brainstorm/src/assets/icon.svg`, `apps/x-manager/src/assets/icon.svg`
- **Glyphs:** `solar:lightbulb-bolt-bold`, `solar:pen-new-square-bold`
- **Author:** Solar Icon Set / 480 Design
- **License:** [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/)
- **Source:** https://www.figma.com/community/file/1166831539721848736 · https://icon-sets.iconify.design/solar/

### Phosphor Icons — MIT

- **Used by:** `apps/rome-table/src/assets/icon.svg`, `apps/discord-digest/src/assets/icon.svg`
- **Glyphs:** `ph:table-fill`, `ph:chat-circle-dots-fill`
- **Author:** Phosphor Icons (Helena Zhang & Tobias Fried)
- **Copyright:** Copyright (c) 2023 Phosphor Icons
- **License:** [MIT](https://github.com/phosphor-icons/core/blob/main/LICENSE)
- **Source:** https://phosphoricons.com

### Mingcute Icons — Apache License 2.0

- **Used by:** `apps/stock-daily/src/assets/icon.svg`
- **Glyphs:** `mingcute:stock-fill`
- **Author:** MingCute Design
- **License:** [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)
- **Source:** https://github.com/Richard9394/MingCute

### Material Symbols — Apache License 2.0

- **Used by:** `apps/survey/src/assets/icon.svg`
- **Glyphs:** `material-symbols:ballot-rounded`
- **Author:** Google LLC
- **License:** [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)
- **Source:** https://fonts.google.com/icons

### GitHub Octicons — MIT

- **Used by:** `apps/code-review/src/assets/icon.svg`
- **Glyphs:** `octicon:git-pull-request`
- **Author:** GitHub, Inc.
- **Copyright:** Copyright (c) 2026 GitHub Inc.
- **License:** [MIT](https://github.com/primer/octicons/blob/main/LICENSE)
- **Source:** https://primer.style/octicons

### TikHub brand artwork — GNU GPL v3.0

- **Used by:** apps/tikhub/src/assets/icon.png (unmodified).
- **Source:** https://github.com/TikHub/TikHub-Multi-Functional-Downloader/blob/845e7f4f5c934550e7ef1ffabef3a9dbd9d125f2/downloader/assets/icon.png
- **Owner:** TikHub; supplied in its official GPL-3.0 repository.
- **License:** upstream GNU General Public License v3.0, preserved at apps/tikhub/src/assets/TIKHUB-ARTWORK-LICENSE.txt; provenance at src/assets/NOTICE.txt.
- This brand asset is not relicensed under the app source's MIT License. The integration does not claim endorsement or grant trademark rights.

### Monid Astrid

- **Used by:** `apps/monid/src/assets/icon.svg` (unmodified).
- **Source:** [Monid's official icon](https://monid.ai/favicon.svg).
- **Usage:** [Monid's brand guidelines](https://monid.ai/brand/) allow integrations to use the supplied mark for app icons. See `apps/monid/src/assets/NOTICE.txt`.

### treg brand mark

- **Used by:** `apps/treg/src/assets/icon.svg` (unmodified).
- **Source:** [treg's official icon](https://treg.to/favicon.svg), identical to [the upstream SVG](https://github.com/superdesigndev/treg/blob/f102e45e71d1fd27c19218798372d1a475b6e526/src/treg/web/favicon.svg).
- **Copyright:** Copyright (c) 2026 Superdesign Dev Pty Ltd (superdesign.dev).
- **License:** tools-registry License (Apache 2.0 with additional terms). See `apps/treg/src/assets/TREG-ARTWORK-LICENSE.txt` and `apps/treg/src/assets/NOTICE.txt`.

## License Texts

### MIT License

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Apache License 2.0 (summary)

Licensed under the Apache License, Version 2.0 (the "License"); you may not use these files except in compliance with the License. You may obtain a copy of the License at https://www.apache.org/licenses/LICENSE-2.0.

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

### Creative Commons Attribution 4.0 (summary)

You are free to share and adapt this material for any purpose, including commercially, under the following terms: you must give appropriate credit, provide a link to the license, and indicate if changes were made. Full license: https://creativecommons.org/licenses/by/4.0/legalcode.
