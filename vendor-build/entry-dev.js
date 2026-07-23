// Entry for the dev-only bundle (vendor-build/paper-shaders-dev.js): the whole
// ship surface plus toProcessedLiquidMetal, the Poisson edge-gradient
// pre-processor that gen-mask.js runs offline to precompute
// icons/hive-liquid-mask.png. Kept out of vendor/paper-shaders.js because the
// popup never calls it — see entry.js and vendor-build/build.sh.
export * from './entry.js'
export { toProcessedLiquidMetal } from './node_modules/@paper-design/shaders/dist/shaders/liquid-metal.js'
