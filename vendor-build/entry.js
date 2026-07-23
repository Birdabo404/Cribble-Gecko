// Entry for the vendored Paper Shaders ship bundle (vendor/paper-shaders.js).
// Only the pieces the popup intro needs: the framework-agnostic ShaderMount,
// the liquid-metal fragment shader, color parsing, and sizing constants.
// The image pre-processor (toProcessedLiquidMetal + Poisson solver, ~12 KB) is
// deliberately NOT here: the popup renders from the precomputed
// icons/hive-liquid-mask.png, and only the dev tool gen-mask.js needs the
// solver — that lives in entry-dev.js / paper-shaders-dev.js.
// Deep dist imports keep the other ~30 shaders out of the bundle (the package
// only exposes a root export that includes them all). Bundled with esbuild as
// an IIFE exposing globalThis.PaperShaders — see vendor-build/build.sh.
import { ShaderMount } from './node_modules/@paper-design/shaders/dist/shader-mount.js'
import {
  liquidMetalFragmentShader,
  LiquidMetalShapes
} from './node_modules/@paper-design/shaders/dist/shaders/liquid-metal.js'
import { getShaderColorFromString } from './node_modules/@paper-design/shaders/dist/get-shader-color-from-string.js'
import { ShaderFitOptions, defaultObjectSizing } from './node_modules/@paper-design/shaders/dist/shader-sizing.js'

export {
  ShaderMount,
  liquidMetalFragmentShader,
  LiquidMetalShapes,
  getShaderColorFromString,
  ShaderFitOptions,
  defaultObjectSizing
}
