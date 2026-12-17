import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  packExtension,
  verifyCrx3Buffer,
  validateExtensionDir
} from '../scripts/pack-crx.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, '../extension');

test('validateExtensionDir passes standardized MV3 manifest, i18n, icons, and CSP checks', () => {
  const manifest = validateExtensionDir(EXT_DIR);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.default_locale, 'zh_CN');
  assert.equal(manifest.minimum_chrome_version, '116');
  assert.ok(manifest.options_ui?.page === 'options.html');
  assert.deepEqual(Object.keys(manifest.icons).sort(), ['128', '16', '32', '48']);
});

test('packExtension produces deterministic CRX3 with valid RSA-SHA256 signature and reusable key', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-dev-crx-test-'));
  const tmpKey = path.join(tmpOut, 'test-signing.pem');

  try {
    const first = packExtension({ srcDir: EXT_DIR, outDir: tmpOut, keyPath: tmpKey, syncPinned: false });
    assert.equal(first.keyGenerated, true);
    assert.match(first.extensionId, /^[a-p]{32}$/);
    assert.equal(fs.existsSync(first.crxPath), true);
    assert.equal(fs.existsSync(first.zipPath), true);
    const unpackedManifest = JSON.parse(fs.readFileSync(path.join(first.unpackedDir, 'manifest.json'), 'utf8'));
    assert.equal(unpackedManifest.key, first.publicKeyBase64);
    assert.ok(first.files.includes('manifest.json'));
    assert.ok(first.files.includes('_locales/zh_CN/messages.json'));
    assert.ok(first.files.includes('_locales/en/messages.json'));
    assert.ok(first.files.includes('options.html'));
    assert.ok(first.files.includes('icons/icon32.png'));

    const crxBytes = fs.readFileSync(first.crxPath);
    const verified = verifyCrx3Buffer(crxBytes);
    assert.equal(verified.valid, true);
    assert.equal(verified.version, 3);
    assert.equal(verified.extensionId, first.extensionId);

    // Plant a stale file and verify incremental in-place sync cleans it WITHOUT deleting dist/extension root
    const statBefore = fs.statSync(first.unpackedDir);
    const staleDir = path.join(first.unpackedDir, 'obsolete');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'stale.js'), '// stale', 'utf8');

    // Repacking with the same key must keep the exact same Chrome Extension ID and preserve root dir inode
    const second = packExtension({ srcDir: EXT_DIR, outDir: tmpOut, keyPath: tmpKey, syncPinned: false });
    assert.equal(second.keyGenerated, false);
    assert.equal(second.extensionId, first.extensionId);
    assert.equal(fs.existsSync(staleDir), false, 'Stale subdir/file should be pruned');
    const statAfter = fs.statSync(second.unpackedDir);
    assert.equal(statAfter.ino, statBefore.ino, 'unpackedDir root should be updated in place, not deleted/recreated');
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
