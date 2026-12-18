#!/usr/bin/env bash
# Builds docs/BACnet-Sim-User-Guide.pdf from the Markdown docs.
# Needs pandoc and Google Chrome/Chromium. Run from the repo root:  bash tools/make-user-guide.sh
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
CHROME=${CHROME:-$(command -v google-chrome || command -v chromium || command -v chromium-browser)}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/style.css" <<'CSS'
@page { size: A4; margin: 18mm 16mm 20mm 16mm; }
body { font-family: "Segoe UI", "DejaVu Sans", Arial, sans-serif; font-size: 10pt; line-height: 1.45; color: #1a1a1a; }
h1 { font-size: 20pt; color: #0b4f6c; border-bottom: 2px solid #0b4f6c; padding-bottom: 4px; page-break-before: always; margin-top: 0; }
h2 { font-size: 13.5pt; color: #0b4f6c; margin-top: 1.4em; page-break-after: avoid; }
h3 { font-size: 11.5pt; page-break-after: avoid; }
hr { display: none; }
code { font-family: Consolas, "DejaVu Sans Mono", monospace; font-size: 8.8pt; background: #f2f4f5; padding: 0 2px; }
pre { background: #f2f4f5; border-left: 3px solid #0b4f6c; padding: 6px 9px; white-space: pre-wrap; word-break: break-all; page-break-inside: avoid; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 0.6em 0; font-size: 9pt; page-break-inside: avoid; }
th, td { border: 1px solid #c8cfd3; padding: 3px 6px; vertical-align: top; text-align: left; }
th { background: #e4edf1; }
a { color: #0b4f6c; }
.cover { height: 250mm; display: flex; flex-direction: column; justify-content: center; }
.cover .t { font-size: 30pt; font-weight: 700; color: #0b4f6c; }
.cover .s { font-size: 14pt; margin-top: 8px; }
.cover .v { margin-top: 30px; color: #555; }
nav#TOC { page-break-before: avoid; }
nav#TOC > ul > li { font-weight: 600; margin-top: 6px; }
nav#TOC ul ul { font-weight: normal; }
nav#TOC ul { list-style: none; padding-left: 1.2em; }
CSS

cat > "$TMP/cover.html" <<HTML
<div class="cover"><div class="t">BACnet/IP Simulator</div>
<div class="s">User Guide - virtual BACnet router + BBMD device simulator</div>
<div class="v">Version $VERSION<br>https://github.com/stevereids/bacnet-sim</div></div>
<h2 style="page-break-before:always">Contents</h2>
HTML

pandoc docs/standalone.md docs/objects-and-import.md docs/node-red.md \
  --from gfm --to html5 --standalone --toc --toc-depth=2 \
  --metadata title="BACnet/IP Simulator User Guide" --metadata pagetitle="BACnet/IP Simulator User Guide" \
  --variable title= --css style.css --include-before-body "$TMP/cover.html" \
  -o "$TMP/guide.html"
# pandoc's template prints the title block; the cover replaces it
sed -i 's#<header id="title-block-header">.*##; /<h1 class="title">/d' "$TMP/guide.html"

"$CHROME" --headless=new --no-sandbox --disable-gpu --no-pdf-header-footer \
  --print-to-pdf="$PWD/docs/BACnet-Sim-User-Guide.pdf" "file://$TMP/guide.html" 2>/dev/null
echo "Wrote docs/BACnet-Sim-User-Guide.pdf (version $VERSION)"
