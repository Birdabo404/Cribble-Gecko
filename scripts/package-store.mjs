#!/usr/bin/env node
// Builds an AMO-ready zip in dist/ from the extension source.
//
// - Strips the dev-only `http://localhost/*` pattern from host_permissions and
//   content_scripts[].matches in the packaged manifest (the working
//   manifest.json on disk is never modified).
// - Removes background.service_worker from the AMO manifest. The source
//   manifest intentionally carries both background forms so the unpacked tree
//   remains cross-browser; Firefox runs background.scripts.
// - Ships only runtime files: no dist/, scripts/, vendor-build/, README,
//   preview harness, SVG icon sources, or dotfiles.
// - Fails if any staged .js still contains debug instrumentation
//   (127.0.0.1 beacons or "#region agent log" blocks).
//
// Usage: node scripts/package-store.mjs
// Output: dist/cribble-gecko-v<version>-amo.zip

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEV_ONLY_PATTERN = 'http://localhost/*';

// Everything the extension needs at runtime, relative to the extension root.
// manifest.json is handled separately (sanitized copy).
const INCLUDE = [
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'config',
  'lib',
  'handlers',
  'fonts',
  'icons',
  'vendor',
];

function sanitizeManifest(manifest) {
  const strip = (patterns) => patterns.filter((p) => p !== DEV_ONLY_PATTERN);
  manifest.host_permissions = strip(manifest.host_permissions);
  for (const script of manifest.content_scripts) {
    script.matches = strip(script.matches);
  }
  if (manifest.background) {
    delete manifest.background.service_worker;
  }
  return manifest;
}

// Skip dotfiles (.DS_Store etc.) and SVG icon sources (only the PNGs ship).
function shouldShip(src) {
  const base = path.basename(src);
  if (base.startsWith('.')) return false;
  if (base.endsWith('.svg')) return false;
  return true;
}

// Guard: no staged JS may ship debug instrumentation (127.0.0.1 beacons or
// "#region agent log" blocks). scripts/ itself is never staged, so this
// file's own literals cannot trip it.
const DEBUG_JS_PATTERN = /127\.0\.0\.1|#region agent log/;

function assertNoDebugJs(dir, root = dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      assertNoDebugJs(full, root);
    } else if (
      entry.name.endsWith('.js') &&
      DEBUG_JS_PATTERN.test(fs.readFileSync(full, 'utf8'))
    ) {
      throw new Error(
        `staged JS still contains debug instrumentation: ${path.relative(root, full)}`,
      );
    }
  }
}

function main() {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'),
  );
  const version = manifest.version;
  const zipName = `cribble-gecko-v${version}-amo.zip`;
  const zipPath = path.join(ROOT, 'dist', zipName);

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cribble-ext-store-'));
  try {
    for (const entry of INCLUDE) {
      const src = path.join(ROOT, entry);
      if (!fs.existsSync(src)) {
        throw new Error(`expected runtime file missing: ${entry}`);
      }
      fs.cpSync(src, path.join(staging, entry), {
        recursive: true,
        filter: shouldShip,
      });
    }

    const sanitized = sanitizeManifest(manifest);
    fs.writeFileSync(
      path.join(staging, 'manifest.json'),
      JSON.stringify(sanitized, null, 2) + '\n',
    );

    assertNoDebugJs(staging);

    fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    fs.rmSync(zipPath, { force: true });
    execFileSync('zip', ['-r', '-X', zipPath, 'manifest.json', ...INCLUDE], {
      cwd: staging,
      stdio: 'inherit',
    });

    // Guard: the packaged manifest must not mention localhost anywhere.
    const packagedManifest = execFileSync(
      'unzip',
      ['-p', zipPath, 'manifest.json'],
      { encoding: 'utf8' },
    );
    if (packagedManifest.includes('localhost')) {
      throw new Error(`packaged manifest still references localhost: ${zipPath}`);
    }

    console.log(`\nPackaged ${path.relative(ROOT, zipPath)} (manifest v${version}, localhost stripped)`);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

main();
