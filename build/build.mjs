#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0
/**
 * Cross-browser MV3 build script for Dloader (Chrome/Brave & Firefox).
 * Copies readable, unminified source files (Store-compliant: no obfuscation).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const distDir = path.join(rootDir, 'dist');

function parseTarget() {
  const arg = process.argv.find((a) => a.startsWith('--target='));
  const raw = (arg ? arg.split('=')[1] : process.env.TARGET_STORE || 'all').toLowerCase();
  if (raw === 'chrome' || raw === 'firefox') return [raw];
  if (raw === 'all') return ['chrome', 'firefox'];
  throw new Error(`Invalid target "${raw}". Expected chrome, firefox, or all.`);
}

function buildTarget(target) {
  const outDir = path.join(distDir, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(srcDir, outDir, { recursive: true });
  fs.copyFileSync(path.join(rootDir, 'LICENSE'), path.join(outDir, 'LICENSE'));
  fs.copyFileSync(path.join(rootDir, 'PRIVACY.md'), path.join(outDir, 'PRIVACY.md'));

  // Write target-specific build-config.js
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const buildConfigPath = path.join(outDir, 'utils', 'build-config.js');
  fs.writeFileSync(
    buildConfigPath,
    `// SPDX-License-Identifier: GPL-3.0\n/**\n * Build-time configuration generated for target: ${target}\n */\nexport const TARGET_STORE = '${target}';\nexport const EXTENSION_VERSION = '${pkg.version}';\nexport const EXTENSION_NAME = 'Dloader';\n`,
    'utf8'
  );

  // Adapt manifest.json per target store/browser
  const manifestPath = path.join(outDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.version = pkg.version;

  if (target === 'chrome') {
    manifest.minimum_chrome_version = '121';
    manifest.background = {
      service_worker: 'background/service-worker.js',
      type: 'module'
    };
    delete manifest.protocol_handlers;
    delete manifest.browser_specific_settings;
  } else if (target === 'firefox') {
    delete manifest.minimum_chrome_version;
    manifest.background = {
      scripts: ['background/service-worker.js'],
      type: 'module'
    };
    manifest.permissions = (manifest.permissions || []).filter(
      (p) => p !== 'offscreen' && p !== 'downloads.ui' && p !== 'downloads.shelf'
    );
    manifest.browser_specific_settings = {
      gecko: {
        id: 'dloader@d4ruerk1',
        strict_min_version: '128.0',
        data_collection_permissions: {
          required: ['none']
        }
      }
    };
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`Built Dloader (${target}) -> ${outDir}`);
}

for (const t of parseTarget()) {
  buildTarget(t);
}
