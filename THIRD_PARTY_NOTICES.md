# Third-party notices

Mezq is licensed under the [AGPL-3.0](LICENSE). This file covers the third-party material included in this repository. Packages installed by pnpm are not included here: each one keeps its own license, and `pnpm licenses list` prints them.

## IBM Plex

Font files in `apps/web/src/styles/fonts/` and `apps/server/src/cores/exports/pdf/fonts/`.
Copyright © 2017 IBM Corp. with Reserved Font Name "Plex". SIL Open Font License 1.1: see `OFL.txt` in each folder, and `SOURCE.txt` for the origin and version. These files stay under that license.

## sRGB2014 color profile

`apps/server/src/cores/exports/pdf/fonts/sRGB2014.icc`. Copyright International Color Consortium, 2015. Included unaltered; its terms are quoted in full in `SOURCE.txt`, in the same folder.

## ICH Q9(R1)

One sentence used as test data in `apps/server/src/cores/evaluations/testing.ts` is adapted from the ICH guideline Q9(R1), Quality Risk Management. © ICH. ICH allows reuse and adaptation with acknowledgement of its copyright and a note that the text was changed. No other regulatory text is included: Mezq's corpus is loaded separately.

## shadcn/ui

Components in `apps/web/src/components/ui/` are based on [shadcn/ui](https://github.com/shadcn-ui/ui), modified for Mezq.

```text
MIT License

Copyright (c) 2023 shadcn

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
