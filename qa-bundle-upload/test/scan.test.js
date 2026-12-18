const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const {
  scanBundleDir,
  findPlatformsMissingDiff,
  parseInfoFile,
  validateZipMagic,
} = require('../src/index.js');

describe('test fixtures', () => {
  const nativeDir = path.join(__dirname, 'fixtures/native-bundles');
  const desktopDir = path.join(__dirname, 'fixtures/desktop-bundle');

  it('native dir has android + ios bundles with .info', () => {
    assert.ok(fs.existsSync(path.join(nativeDir, 'android-bundle.zip')));
    assert.ok(fs.existsSync(path.join(nativeDir, 'android-bundle.zip.info')));
    assert.ok(fs.existsSync(path.join(nativeDir, 'ios-bundle.zip')));
    assert.ok(fs.existsSync(path.join(nativeDir, 'ios-bundle.zip.info')));
  });

  it('desktop dir has electron bundle with .json.info', () => {
    assert.ok(fs.existsSync(path.join(desktopDir, 'electron-bundle.zip')));
    assert.ok(fs.existsSync(path.join(desktopDir, 'electron-bundle.json.info')));
  });

  it('ZIP files start with magic bytes', () => {
    const buf = fs.readFileSync(path.join(nativeDir, 'android-bundle.zip'));
    assert.equal(buf[0], 0x50);
    assert.equal(buf[1], 0x4b);
    assert.equal(buf[2], 0x03);
    assert.equal(buf[3], 0x04);
  });

  it('.info files contain valid JSON with required fields', () => {
    const info = JSON.parse(fs.readFileSync(path.join(nativeDir, 'android-bundle.zip.info'), 'utf8'));
    assert.ok(info.appVersion);
    assert.ok(info.appType);
    assert.ok(info.sha256);
    assert.ok(info.fileName);
  });
});

describe('scanBundleDir', () => {
  const nativeDir = path.join(__dirname, 'fixtures/native-bundles');
  const desktopDir = path.join(__dirname, 'fixtures/desktop-bundle');

  it('finds android + ios bundles in native dir', () => {
    const bundles = scanBundleDir(nativeDir);
    assert.equal(bundles.length, 2);
    const names = bundles.map((b) => path.basename(b.zipPath)).sort();
    assert.deepEqual(names, ['android-bundle.zip', 'ios-bundle.zip']);
  });

  it('finds electron bundle in desktop dir', () => {
    const bundles = scanBundleDir(desktopDir);
    assert.equal(bundles.length, 1);
    assert.equal(path.basename(bundles[0].zipPath), 'electron-bundle.zip');
  });

  it('each bundle has matching infoPath', () => {
    const bundles = scanBundleDir(nativeDir);
    for (const b of bundles) {
      assert.ok(fs.existsSync(b.infoPath), `infoPath should exist: ${b.infoPath}`);
    }
  });

  it('throws on non-existent directory', () => {
    assert.throws(() => scanBundleDir('/tmp/does-not-exist-xyz'), /not found/i);
  });

  it('throws on directory with no bundles', () => {
    const emptyDir = path.join(__dirname, 'fixtures');
    assert.throws(() => scanBundleDir(emptyDir), /no bundle/i);
  });

  it('distinguishes full and diff bundles across ios, android, and electron', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-scan-diff-'));
    try {
      const dummyZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
      const sha = 'a'.repeat(64);
      for (const platform of ['ios', 'android', 'electron']) {
        const ext = platform === 'electron' ? '.json.info' : '.zip.info';
        for (const isDiff of [false, true]) {
          const base = `${platform}${isDiff ? '-diff' : ''}-bundle`;
          fs.writeFileSync(path.join(tmpDir, `${base}.zip`), dummyZip);
          fs.writeFileSync(
            path.join(tmpDir, `${base}${ext}`),
            JSON.stringify({ appVersion: '6.9.0', appType: platform, sha256: sha, fileName: `${base}.zip` })
          );
        }
        // Diff manifest sidecar must be ignored by scanBundleDir
        fs.writeFileSync(path.join(tmpDir, `${platform}.diff-manifest.json.info`), '{}');
      }

      const bundles = scanBundleDir(tmpDir);
      assert.equal(bundles.length, 6);
      assert.deepEqual(
        bundles.map((b) => ({
          zip: path.basename(b.zipPath),
          platform: b.platform,
          bundleType: b.bundleType,
          isDiff: b.isDiff,
        })),
        [
          { zip: 'android-bundle.zip', platform: 'android', bundleType: 'full', isDiff: false },
          { zip: 'android-diff-bundle.zip', platform: 'android', bundleType: 'diff', isDiff: true },
          { zip: 'electron-bundle.zip', platform: 'electron', bundleType: 'full', isDiff: false },
          { zip: 'electron-diff-bundle.zip', platform: 'electron', bundleType: 'diff', isDiff: true },
          { zip: 'ios-bundle.zip', platform: 'ios', bundleType: 'full', isDiff: false },
          { zip: 'ios-diff-bundle.zip', platform: 'ios', bundleType: 'diff', isDiff: true },
        ]
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown bundle ZIP naming instead of defaulting to full', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-scan-unknown-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'android-patch-bundle.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      fs.writeFileSync(path.join(tmpDir, 'android-patch-bundle.zip.info'), '{}');
      assert.throws(() => scanBundleDir(tmpDir), /unsupported bundle ZIP filename/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('findPlatformsMissingDiff', () => {
  it('returns only platforms that have a full bundle without a corresponding diff bundle', () => {
    assert.deepEqual(
      findPlatformsMissingDiff([
        { platform: 'ios', bundleType: 'full' },
        { platform: 'android', bundleType: 'full' },
      ]),
      ['android', 'ios']
    );

    assert.deepEqual(
      findPlatformsMissingDiff([
        { platform: 'ios', bundleType: 'full' },
        { platform: 'ios', bundleType: 'diff' },
        { platform: 'android', bundleType: 'full' },
      ]),
      ['android']
    );

    assert.deepEqual(
      findPlatformsMissingDiff([
        { platform: 'electron', bundleType: 'full' },
        { platform: 'electron', bundleType: 'diff' },
      ]),
      []
    );
  });
});

describe('parseInfoFile', () => {
  const nativeDir = path.join(__dirname, 'fixtures/native-bundles');
  const desktopDir = path.join(__dirname, 'fixtures/desktop-bundle');

  it('parses valid .info and returns metadata', () => {
    const infoPath = path.join(nativeDir, 'android-bundle.zip.info');
    const meta = parseInfoFile(infoPath);
    assert.equal(meta.appVersion, '6.1.0');
    assert.equal(meta.platform, 'android');
    assert.equal(meta.bundleType, 'full');
    assert.equal(meta.isDiff, false);
    assert.ok(meta.sha256);
  });

  it('maps appType to platform', () => {
    const infoPath = path.join(nativeDir, 'ios-bundle.zip.info');
    const meta = parseInfoFile(infoPath);
    assert.equal(meta.platform, 'ios');
    assert.equal(meta.bundleType, 'full');
  });

  it('handles electron .json.info format', () => {
    const infoPath = path.join(desktopDir, 'electron-bundle.json.info');
    const meta = parseInfoFile(infoPath);
    assert.equal(meta.platform, 'electron');
    assert.equal(meta.appVersion, '6.1.0');
    assert.equal(meta.bundleType, 'full');
  });

  it('parses diff .info files and enforces consistency', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-parse-diff-'));
    try {
      const sha = 'b'.repeat(64);
      const diffInfoPath = path.join(tmpDir, 'ios-diff-bundle.zip.info');
      fs.writeFileSync(
        diffInfoPath,
        JSON.stringify({ appVersion: '6.9.0', appType: 'ios', sha256: sha, fileName: 'ios-diff-bundle.zip' })
      );
      const meta = parseInfoFile(diffInfoPath);
      assert.equal(meta.platform, 'ios');
      assert.equal(meta.bundleType, 'diff');
      assert.equal(meta.isDiff, true);

      // Unknown explicit bundleType rejected
      const badTypePath = path.join(tmpDir, 'android-bundle.zip.info');
      fs.writeFileSync(
        badTypePath,
        JSON.stringify({ appVersion: '6.9.0', appType: 'android', sha256: sha, bundleType: 'patch' })
      );
      assert.throws(() => parseInfoFile(badTypePath), /invalid bundleType/i);

      // Conflicting fileName rejected
      const conflictPath = path.join(tmpDir, 'electron-diff-bundle.json.info');
      fs.writeFileSync(
        conflictPath,
        JSON.stringify({
          appVersion: '6.9.0',
          appType: 'electron',
          sha256: sha,
          fileName: 'electron-bundle.zip',
        })
      );
      assert.throws(() => parseInfoFile(conflictPath), /conflicts with expected "diff"/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('validateZipMagic', () => {
  it('accepts valid ZIP buffer', () => {
    const buf = fs.readFileSync(path.join(__dirname, 'fixtures/native-bundles/android-bundle.zip'));
    assert.doesNotThrow(() => validateZipMagic(buf, 'android'));
  });

  it('rejects non-ZIP buffer', () => {
    const buf = Buffer.from('not a zip file');
    assert.throws(() => validateZipMagic(buf, 'test'), /not a valid ZIP/);
  });
});
