#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_SRC_DIR = path.join(ROOT_DIR, 'extension');
const EXT_MV2_OVERLAY_DIR = path.join(ROOT_DIR, 'extension-mv2');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const KEYS_DIR = path.join(ROOT_DIR, '.keys');
const DEFAULT_KEY_PATH = path.join(KEYS_DIR, 'ex-dev.pem');

// ---------- Protobuf minimal encoder/decoder (CRX3) ----------
function encodeVarint(num) {
  const out = [];
  let n = num >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}

function encodeLengthDelimitedField(fieldNumber, payload) {
  const tag = (fieldNumber << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(payload.length), payload]);
}

function decodeVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    value += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return { value, nextOffset: pos };
    shift += 7;
    if (shift > 35) throw new Error('Varint overflow');
  }
  throw new Error('Unexpected EOF reading varint');
}

function parseProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const slice = buf.subarray(pos, pos + len.value);
      pos += len.value;
      fields.push({ fieldNumber, wireType, value: slice });
    } else if (wireType === 0) {
      const val = decodeVarint(buf, pos);
      pos = val.nextOffset;
      fields.push({ fieldNumber, wireType, value: val.value });
    } else {
      throw new Error(`Unsupported protobuf wireType: ${wireType}`);
    }
  }
  return fields;
}

// ---------- Standard PKZIP writer (POSIX '/' paths, UTF-8) ----------
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function collectFiles(baseDir, currentDir = baseDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '_locales') continue;
    if (entry.name === 'Thumbs.db' || entry.name === '.DS_Store') continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(baseDir, fullPath, acc);
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, fullPath).split(path.sep).join('/');
      acc.push({ fullPath, relPosix });
    }
  }
  return acc;
}

export function createZipBuffer(dirPath, options = {}) {
  const files = collectFiles(dirPath);
  const overrides = options.overrides || {};
  const prefix = options.prefix || '';
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const raw = Object.prototype.hasOwnProperty.call(overrides, file.relPosix)
      ? overrides[file.relPosix]
      : fs.readFileSync(file.fullPath);
    const stat = fs.statSync(file.fullPath);
    const { dosTime, dosDate } = toDosDateTime(stat.mtime);
    const entryName = prefix + file.relPosix;
    const nameBuf = Buffer.from(entryName, 'utf8');
    const checksum = crc32(raw);

    // Store already-compressed PNGs, deflate text/JS/JSON/CSS/HTML
    const isCompressed = /\.(png|jpg|jpeg|webp|gif|zip|woff2)$/i.test(file.relPosix);
    const compressed = isCompressed ? raw : zlib.deflateRawSync(raw, { level: 9 });
    const method = isCompressed ? 0 : 8;
    const flags = 0x0800; // UTF-8 filename

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    zipBuffer: Buffer.concat([...localParts, centralDir, eocd]),
    files: files.map((f) => f.relPosix)
  };
}

// ---------- Chrome Extension ID & Validation ----------
export function computeExtensionIdFromSpki(spkiDer) {
  const hash = crypto.createHash('sha256').update(spkiDer).digest();
  const crxIdBytes = hash.subarray(0, 16);
  let id = '';
  for (const byte of crxIdBytes) {
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return { extensionId: id, crxIdBytes };
}

export function validateExtensionDir(extDir, pkgJsonPath = path.join(ROOT_DIR, 'package.json')) {
  const errors = [];
  const manifestPath = path.join(extDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json at ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const pkg = fs.existsSync(pkgJsonPath) ? JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) : null;

  if (manifest.manifest_version !== 2 && manifest.manifest_version !== 3) {
    errors.push('manifest_version must be 2 or 3');
  }
  const isMv2 = manifest.manifest_version === 2;
  const actionConfig = isMv2 ? manifest.browser_action : manifest.action;
  if (!actionConfig) {
    errors.push(isMv2 ? 'MV2 manifest must declare "browser_action"' : 'MV3 manifest must declare "action"');
  }
  if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(manifest.version || '')) {
    errors.push(`Invalid manifest.version: ${manifest.version}`);
  }
  if (pkg && pkg.version && manifest.version !== pkg.version) {
    errors.push(`Version mismatch: manifest.json (${manifest.version}) !== package.json (${pkg.version})`);
  }
  if ((manifest.permissions || []).includes('debugger')) {
    errors.push('manifest must not declare "debugger" permission');
  }
  if (isMv2) {
    if (manifest.host_permissions) {
      errors.push('MV2 manifest must not declare "host_permissions" (put host patterns in "permissions")');
    }
    if ((manifest.permissions || []).includes('scripting')) {
      errors.push('MV2 manifest must not declare MV3-only "scripting" permission');
    }
    if (typeof manifest.content_security_policy !== 'string') {
      errors.push('MV2 manifest must declare string "content_security_policy"');
    }
    for (const cs of manifest.content_scripts || []) {
      if (cs.world) {
        errors.push('MV2 content_scripts must not declare MV3-only "world" field');
      }
    }
    for (const res of manifest.web_accessible_resources || []) {
      if (typeof res !== 'string') {
        errors.push('MV2 web_accessible_resources entries must be string paths');
        continue;
      }
      const abs = path.join(extDir, res);
      if (!fs.existsSync(abs)) errors.push(`Missing web_accessible_resource: ${res}`);
    }
  }

  // Check default_locale & __MSG_*__ placeholders
  const i18nKeys = new Set();
  for (const field of [manifest.name, manifest.short_name, manifest.description, actionConfig?.default_title]) {
    if (typeof field === 'string') {
      const m = /^__MSG_([A-Za-z0-9_]+)__$/.exec(field);
      if (m) i18nKeys.add(m[1]);
    }
  }
  if (i18nKeys.size > 0) {
    if (!manifest.default_locale) {
      errors.push('manifest uses __MSG_*__ placeholders without default_locale');
    } else {
      const localesDir = path.join(extDir, '_locales');
      const localeDirs = fs.existsSync(localesDir)
        ? fs.readdirSync(localesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
        : [];
      if (!localeDirs.includes(manifest.default_locale)) {
        errors.push(`Missing default_locale folder: _locales/${manifest.default_locale}`);
      }
      for (const loc of localeDirs) {
        const msgFile = path.join(localesDir, loc, 'messages.json');
        if (!fs.existsSync(msgFile)) {
          errors.push(`Missing ${msgFile}`);
          continue;
        }
        const messages = JSON.parse(fs.readFileSync(msgFile, 'utf8'));
        for (const key of i18nKeys) {
          if (!messages[key] || !messages[key].message) {
            errors.push(`Missing i18n key "${key}" in _locales/${loc}/messages.json`);
          }
        }
      }
    }
  }

  // Check referenced icons & PNG header + dimensions
  const iconRefs = new Set([
    ...Object.values(manifest.icons || {}),
    ...Object.values(actionConfig?.default_icon || {})
  ]);
  for (const rel of iconRefs) {
    const abs = path.join(extDir, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing icon file: ${rel}`);
      continue;
    }
    const buf = fs.readFileSync(abs);
    const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (buf.length < 24 || !pngSig.every((b, idx) => buf[idx] === b)) {
      errors.push(`Invalid PNG signature: ${rel}`);
    }
  }

  // Check HTML pages for zero inline scripts/styles (strict CSP compliance)
  for (const htmlRel of [actionConfig?.default_popup, manifest.options_ui?.page].filter(Boolean)) {
    const abs = path.join(extDir, htmlRel);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing HTML page: ${htmlRel}`);
      continue;
    }
    const html = fs.readFileSync(abs, 'utf8');
    if (/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(html)) {
      errors.push(`Inline <script> forbidden by CSP in ${htmlRel}`);
    }
    if (/\son[a-z]+\s*=/i.test(html)) {
      errors.push(`Inline event handler attribute forbidden by CSP in ${htmlRel}`);
    }
  }

  // Check background & content scripts exist
  if (!isMv2 && manifest.background?.service_worker) {
    const abs = path.join(extDir, manifest.background.service_worker);
    if (!fs.existsSync(abs)) errors.push(`Missing service_worker: ${manifest.background.service_worker}`);
  }
  if (isMv2) {
    if (Array.isArray(manifest.background?.scripts)) {
      for (const scriptRel of manifest.background.scripts) {
        const abs = path.join(extDir, scriptRel);
        if (!fs.existsSync(abs)) errors.push(`Missing background script: ${scriptRel}`);
      }
    } else if (manifest.background?.page) {
      const abs = path.join(extDir, manifest.background.page);
      if (!fs.existsSync(abs)) errors.push(`Missing background page: ${manifest.background.page}`);
    } else {
      errors.push('MV2 manifest must declare background.scripts or background.page');
    }
  }
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) {
      const abs = path.join(extDir, js);
      if (!fs.existsSync(abs)) errors.push(`Missing content_script: ${js}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Extension validation failed:\n- ${errors.join('\n- ')}`);
  }
  return manifest;
}

// ---------- CRX3 Builder & Cryptographic Verifier ----------
export function ensureSigningKey(keyPath = DEFAULT_KEY_PATH) {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  if (fs.existsSync(keyPath)) {
    const pem = fs.readFileSync(keyPath, 'utf8');
    return {
      privateKey: crypto.createPrivateKey(pem),
      keyPath,
      generated: false
    };
  }
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001
  });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(keyPath, pem, { mode: 0o600 });
  return { privateKey, keyPath, generated: true };
}

export function buildCrx3Buffer(zipBuffer, privateKey) {
  const spkiDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const { extensionId, crxIdBytes } = computeExtensionIdFromSpki(spkiDer);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimitedField(1, crxIdBytes);

  // Signature payload: "CRX3 SignedData\0" + uint32LE(signedHeaderData.length) + signedHeaderData + zipBuffer
  const prefix = Buffer.from('CRX3 SignedData\x00', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(prefix);
  signer.update(lenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBuffer);
  const signature = signer.sign(privateKey);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([
    encodeLengthDelimitedField(1, spkiDer),
    encodeLengthDelimitedField(2, signature)
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const crxHeader = Buffer.concat([
    encodeLengthDelimitedField(2, proof),
    encodeLengthDelimitedField(10000, signedHeaderData)
  ]);

  const magic = Buffer.from('Cr24', 'ascii');
  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(3, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(crxHeader.length, 0);

  const crxBuffer = Buffer.concat([magic, versionBuf, headerLenBuf, crxHeader, zipBuffer]);
  return { crxBuffer, extensionId };
}

export function verifyCrx3Buffer(crxBuffer) {
  if (crxBuffer.length < 12) throw new Error('CRX buffer too small');
  const magic = crxBuffer.subarray(0, 4).toString('ascii');
  if (magic !== 'Cr24') throw new Error(`Invalid CRX magic: ${magic}`);
  const version = crxBuffer.readUInt32LE(4);
  if (version !== 3) throw new Error(`Expected CRX version 3, got ${version}`);
  const headerLen = crxBuffer.readUInt32LE(8);
  const headerBytes = crxBuffer.subarray(12, 12 + headerLen);
  const zipBytes = crxBuffer.subarray(12 + headerLen);

  if (zipBytes.length < 4 || zipBytes.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('CRX payload does not start with valid PKZIP local file header');
  }

  const headerFields = parseProtoFields(headerBytes);
  const proofField = headerFields.find((f) => f.fieldNumber === 2);
  const signedDataField = headerFields.find((f) => f.fieldNumber === 10000);
  if (!proofField || !signedDataField) {
    throw new Error('CRX3 header missing sha256_with_rsa proof or signed_header_data');
  }

  const proofFields = parseProtoFields(proofField.value);
  const spkiDer = proofFields.find((f) => f.fieldNumber === 1)?.value;
  const signature = proofFields.find((f) => f.fieldNumber === 2)?.value;
  if (!spkiDer || !signature) {
    throw new Error('CRX3 AsymmetricKeyProof missing public_key or signature');
  }

  const signedFields = parseProtoFields(signedDataField.value);
  const crxIdBytes = signedFields.find((f) => f.fieldNumber === 1)?.value;
  const { extensionId, crxIdBytes: expectedCrxId } = computeExtensionIdFromSpki(spkiDer);
  if (!crxIdBytes || !crxIdBytes.equals(expectedCrxId)) {
    throw new Error('CRX3 crx_id does not match SHA-256(public_key)[0..16]');
  }

  const prefix = Buffer.from('CRX3 SignedData\x00', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedDataField.value.length, 0);

  const publicKey = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(prefix);
  verifier.update(lenBuf);
  verifier.update(signedDataField.value);
  verifier.update(zipBytes);
  const validSig = verifier.verify(publicKey, signature);
  if (!validSig) {
    throw new Error('CRX3 RSA-SHA256 signature verification FAILED');
  }

  return {
    valid: true,
    version,
    extensionId,
    headerBytes: headerLen,
    zipBytes: zipBytes.length,
    totalBytes: crxBuffer.length
  };
}

function pruneEmptyDirs(dirPath, rootDir) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dirPath, entry.name), rootDir);
    }
  }
  if (dirPath !== rootDir && fs.readdirSync(dirPath).length === 0) {
    fs.rmdirSync(dirPath);
  }
}

function syncCleanExtension(srcDir, dstDir, overlayDir = null) {
  // Update dist/extension* IN PLACE without deleting the root directory itself
  // (avoids breaking Windows directory handles if Chrome/QaxBrowser has loaded it unpacked)
  fs.mkdirSync(dstDir, { recursive: true });
  const fileMap = new Map();
  for (const f of collectFiles(srcDir)) {
    fileMap.set(f.relPosix, f.fullPath);
  }
  if (overlayDir && fs.existsSync(overlayDir)) {
    for (const f of collectFiles(overlayDir)) {
      fileMap.set(f.relPosix, f.fullPath);
    }
  }

  // Remove only stale files that no longer exist in merged source set
  if (fs.existsSync(dstDir)) {
    for (const existing of collectFiles(dstDir)) {
      if (!fileMap.has(existing.relPosix)) {
        fs.rmSync(existing.fullPath, { force: true });
      }
    }
    pruneEmptyDirs(dstDir, dstDir);
  }

  for (const [relPosix, srcPath] of fileMap.entries()) {
    const outPath = path.join(dstDir, relPosix);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const srcBuf = fs.readFileSync(srcPath);
    if (fs.existsSync(outPath)) {
      const dstBuf = fs.readFileSync(outPath);
      if (dstBuf.equals(srcBuf)) continue;
    }
    fs.writeFileSync(outPath, srcBuf);
  }
}

export function packExtension(options = {}) {
  const target = options.target || 'mv3';
  if (target !== 'mv3' && target !== 'mv2') {
    throw new Error(`Unsupported pack target: ${target} (expected "mv3" or "mv2")`);
  }
  const srcDir = options.srcDir || EXT_SRC_DIR;
  const overlayDir = target === 'mv2' ? (options.overlayDir || EXT_MV2_OVERLAY_DIR) : null;
  const outDir = options.outDir || DIST_DIR;
  const keyPath = options.keyPath || DEFAULT_KEY_PATH;

  if (target === 'mv2' && !fs.existsSync(overlayDir)) {
    throw new Error(`Missing MV2 overlay directory at ${overlayDir}`);
  }

  const { privateKey, generated } = ensureSigningKey(keyPath);
  const spkiDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const spkiBase64 = spkiDer.toString('base64');
  const { extensionId } = computeExtensionIdFromSpki(spkiDer);

  fs.mkdirSync(outDir, { recursive: true });
  const unpackedDir = path.join(outDir, target === 'mv2' ? 'extension-mv2' : 'extension');
  syncCleanExtension(srcDir, unpackedDir, overlayDir);

  const manifest = validateExtensionDir(unpackedDir);
  if (target === 'mv3' && manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3 for target "mv3", got ${manifest.manifest_version}`);
  }
  if (target === 'mv2' && manifest.manifest_version !== 2) {
    throw new Error(`Expected manifest_version 2 for target "mv2", got ${manifest.manifest_version}`);
  }
  const version = manifest.version;

  // Pin public key into unpacked manifest.json so unpacked loading always keeps fixed extensionId
  const unpackedManifest = { ...manifest, key: spkiBase64 };
  fs.writeFileSync(
    path.join(unpackedDir, 'manifest.json'),
    JSON.stringify(unpackedManifest, null, 2) + '\n',
    'utf8'
  );

  // Strip "key" inside ZIP/CRX manifest (Chrome Web Store rejects "key" in uploaded ZIP; CRX3 embeds SPKI in header)
  const storeManifest = { ...manifest };
  delete storeManifest.key;
  const storeManifestBuf = Buffer.from(JSON.stringify(storeManifest, null, 2) + '\n', 'utf8');

  const { zipBuffer, files } = createZipBuffer(unpackedDir, {
    overrides: { 'manifest.json': storeManifestBuf }
  });
  const suffix = target === 'mv2' ? '-mv2' : '';
  const zipPath = path.join(outDir, `ex-dev-extension${suffix}-v${version}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);

  const { crxBuffer } = buildCrx3Buffer(zipBuffer, privateKey);
  const crxPath = path.join(outDir, `ex-dev-extension${suffix}-v${version}.crx`);
  fs.writeFileSync(crxPath, crxBuffer);

  // Sync pinned extensionId metadata for local MCP bridge when packing default project
  if (options.syncPinned !== false && path.resolve(keyPath) === path.resolve(DEFAULT_KEY_PATH)) {
    const pinnedFile = path.join(ROOT_DIR, 'mcp', 'pinned-extension.json');
    fs.writeFileSync(pinnedFile, JSON.stringify({ extensionId }, null, 2) + '\n', 'utf8');
  }

  const verification = verifyCrx3Buffer(crxBuffer);
  const sha256 = crypto.createHash('sha256').update(crxBuffer).digest('hex');

  return {
    target,
    manifestVersion: manifest.manifest_version,
    version,
    extensionId,
    publicKeyBase64: spkiBase64,
    fileCount: files.length,
    files,
    unpackedDir,
    zipPath,
    crxPath,
    keyPath,
    keyGenerated: generated,
    sha256,
    verification
  };
}

export function packAllExtensions(options = {}) {
  const mv3 = packExtension({ ...options, target: 'mv3' });
  const mv2 = packExtension({ ...options, target: 'mv2', syncPinned: false });
  return { mv3, mv2 };
}

function summarizePackResult(res) {
  return {
    ok: true,
    target: res.target,
    manifestVersion: res.manifestVersion,
    version: res.version,
    extensionId: res.extensionId,
    fileCount: res.fileCount,
    crxPath: res.crxPath,
    zipPath: res.zipPath,
    unpackedDir: res.unpackedDir,
    keyPath: res.keyPath,
    keyGenerated: res.keyGenerated,
    crxBytes: res.verification.totalBytes,
    crxSha256: res.sha256
  };
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let keyPath = DEFAULT_KEY_PATH;
  let target = 'mv3';
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--key' && process.argv[i + 1]) {
      keyPath = path.resolve(process.argv[++i]);
    } else if (process.argv[i].startsWith('--key=')) {
      keyPath = path.resolve(process.argv[i].slice('--key='.length));
    } else if (process.argv[i] === '--target' && process.argv[i + 1]) {
      target = process.argv[++i];
    } else if (process.argv[i].startsWith('--target=')) {
      target = process.argv[i].slice('--target='.length);
    }
  }

  if (target === 'all') {
    const { mv3, mv2 } = packAllExtensions({ keyPath });
    console.log(JSON.stringify({
      ok: true,
      target: 'all',
      mv3: summarizePackResult(mv3),
      mv2: summarizePackResult(mv2)
    }, null, 2));
  } else {
    const res = packExtension({ keyPath, target });
    console.log(JSON.stringify(summarizePackResult(res), null, 2));
  }
}
