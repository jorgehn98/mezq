#!/usr/bin/env bash
# Builds the PDF fixtures of the knowledge tests (T13) from the PDF that make-libreoffice.py exports,
# with Ghostscript (10.x):
#
#   libreoffice.pdf  LibreOffice's PDF with printed page labels added: i, 1, 2, 3 (a front page in roman)
#   scanned.pdf      the same pages as images only, as a scanner writes them: no text layer at all
#   gaps.pdf         pages 1 to 3 with text and page 4 as an image: text with a gap
#
#   bash make-pdf.sh <work dir>/libreoffice-raw.pdf
#
# The outputs are committed; CI never runs this.
set -euo pipefail
raw=$1
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/labels.ps" <<'PS'
[/_objdef {labels} /type /dict /OBJ pdfmark
[{labels} <</Nums [0 <</S /r>> 1 <</S /D>>]>> /PUT pdfmark
[{Catalog} <</PageLabels {labels}>> /PUT pdfmark
PS
gs -q -dSAFER -sDEVICE=pdfwrite -o "$here/libreoffice.pdf" "$raw" "$work/labels.ps"
gs -q -dSAFER -sDEVICE=pdfimage8 -r50 -o "$here/scanned.pdf" "$here/libreoffice.pdf"
gs -q -dSAFER -sDEVICE=pdfwrite -dFirstPage=1 -dLastPage=3 -o "$work/text.pdf" "$here/libreoffice.pdf"
gs -q -dSAFER -sDEVICE=pdfimage8 -r50 -dFirstPage=4 -dLastPage=4 -o "$work/image.pdf" "$here/libreoffice.pdf"
gs -q -dSAFER -sDEVICE=pdfwrite -o "$here/gaps.pdf" "$work/text.pdf" "$work/image.pdf"