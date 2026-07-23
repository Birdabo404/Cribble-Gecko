#!/bin/sh
# Regenerates the Paper Shaders bundles from @paper-design/shaders:
#   ../vendor/paper-shaders.js  — ship bundle loaded by popup.html. No Poisson
#                                 pre-processor: the popup renders from the
#                                 precomputed icons/hive-liquid-mask.png.
#   ./paper-shaders-dev.js      — dev bundle for gen-mask.js: ship surface plus
#                                 toProcessedLiquidMetal (Poisson solver).
#                                 Never shipped.
# Run from vendor-build/:  npm install && sh build.sh
set -e
cd "$(dirname "$0")"

VERSION=$(node -p "require('./node_modules/@paper-design/shaders/package.json').version")

./node_modules/.bin/esbuild entry.js \
  --bundle \
  --format=iife \
  --global-name=PaperShaders \
  --outfile=../vendor/paper-shaders.js \
  --banner:js="/*! @paper-design/shaders v${VERSION} (Apache-2.0) — https://github.com/paper-design/shaders
 * Vendored subset for the Cribble extension intro: ShaderMount + LiquidMetal.
 * Regenerate with vendor-build/build.sh. Do not edit by hand. */"

./node_modules/.bin/esbuild entry-dev.js \
  --bundle \
  --format=iife \
  --global-name=PaperShaders \
  --outfile=paper-shaders-dev.js \
  --banner:js="/*! @paper-design/shaders v${VERSION} (Apache-2.0) — https://github.com/paper-design/shaders
 * Dev-only bundle for vendor-build/gen-mask.js: the vendored subset plus
 * toProcessedLiquidMetal (Poisson pre-processor). Never shipped.
 * Regenerate with vendor-build/build.sh. Do not edit by hand. */"

echo "vendor/paper-shaders.js written ($(wc -c < ../vendor/paper-shaders.js) bytes)"
echo "vendor-build/paper-shaders-dev.js written ($(wc -c < paper-shaders-dev.js) bytes)"
