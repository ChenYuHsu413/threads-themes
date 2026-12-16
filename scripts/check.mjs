// Validates the extension before packaging:
//  - manifest.json parses and its version matches package.json
//  - every file the manifest / popup references exists
//  - every .js file passes `node --check`
//  - every Chinese UI string sent through t() / tr() has an English translation
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { EXT_DIR, ROOT, listFiles, readManifest, readPackage } from './lib.mjs';

const CJK = /[\u4e00-\u9fff]/;

// Loads src/i18n.js and returns the Chinese keys that have no English text.
function missingTranslations(jsFiles) {
  const window = {};
  runInNewContext(readFileSync(join(EXT_DIR, 'src/i18n.js'), 'utf8'), {
    window, navigator: { language: 'en' }, document: {}
  });
  const known = new Set(window.TO_I18N.keys());
  const used = new Set();
  const sources = [
    ...jsFiles.map((rel) => join(EXT_DIR, rel)),
    join(ROOT, 'scripts/userscript.mjs')
  ];
  for (const file of sources) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(/(?<![\w$.])(?:t|tr)\('((?:[^'\\]|\\.)*)'/g)) used.add(m[1]);
  }
  const popup = readFileSync(join(EXT_DIR, 'popup/popup.html'), 'utf8');
  for (const m of popup.matchAll(/<[^>]*\bdata-i18n\b[^>]*>([^<]+)</g)) used.add(m[1].trim());
  for (const m of popup.matchAll(/(?:title|placeholder)="([^"]+)"[^>]*data-i18n-(?:title|placeholder)/g)) used.add(m[1]);
  return [...used].filter((key) => CJK.test(key) && !known.has(key));
}

export function check({ quiet = false } = {}) {
  const errors = [];
  const log = (...a) => { if (!quiet) console.log(...a); };

  let manifest;
  try {
    manifest = readManifest();
  } catch (e) {
    throw new Error(`manifest.json is not valid JSON: ${e.message}`);
  }
  const pkg = readPackage();

  if (manifest.manifest_version !== 3) errors.push('manifest_version must be 3');
  if (manifest.version !== pkg.version) {
    errors.push(`version mismatch: package.json ${pkg.version} vs manifest.json ${manifest.version} (run "npm run sync-version")`);
  }

  const referenced = new Set();
  const add = (p) => { if (typeof p === 'string') referenced.add(p); };
  Object.values(manifest.icons || {}).forEach(add);
  Object.values(manifest.action?.default_icon || {}).forEach(add);
  add(manifest.action?.default_popup);
  add(manifest.background?.service_worker);
  for (const cs of manifest.content_scripts || []) {
    (cs.js || []).forEach(add);
    (cs.css || []).forEach(add);
  }

  // Local scripts / styles linked from the popup page.
  if (manifest.action?.default_popup) {
    const popupPath = manifest.action.default_popup;
    const popupDir = popupPath.split('/').slice(0, -1).join('/');
    const html = readFileSync(join(EXT_DIR, popupPath), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = m[1];
      if (/^(https?:|data:|#)/.test(ref)) continue;
      add(new URL(ref, `file:///x/${popupDir}/`).pathname.replace(/^\/x\//, ''));
    }
  }

  for (const rel of referenced) {
    if (!existsSync(join(EXT_DIR, rel))) errors.push(`missing file referenced by extension: ${rel}`);
  }

  const jsFiles = listFiles(EXT_DIR).filter((f) => f.endsWith('.js'));
  for (const rel of jsFiles) {
    const res = spawnSync(process.execPath, ['--check', join(EXT_DIR, rel)], { encoding: 'utf8' });
    if (res.status !== 0) errors.push(`syntax error in ${rel}:\n${res.stderr.trim()}`);
  }

  for (const key of missingTranslations(jsFiles)) errors.push(`missing English text in src/i18n.js: ${key}`);

  if (errors.length) {
    throw new Error(`Extension check failed:\n- ${errors.join('\n- ')}`);
  }
  log(`✔ manifest v${manifest.version}, ${referenced.size} referenced files, ${jsFiles.length} scripts OK`);
  return { manifest, pkg };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    check();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
