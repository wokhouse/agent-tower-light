#!/bin/sh
set -eu
cd "$(dirname "$0")"
py=../sound-16-mono-left/.venv/bin/python
"$py" -B lettering.py
(cd native && bun node_modules/.bin/tsci build index.circuit.tsx --disable-parts-engine && bun node_modules/.bin/tsci export dist/index/circuit.json -f gerbers -o export.zip)
"$py" -B verify.py
