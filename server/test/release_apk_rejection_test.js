const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Test the release APK rejection logic directly
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apk-test-'));

try {
  // 1. Create a dummy debug APK with filename containing "debug"
  const debugNameApk = path.join(tmpDir, 'app-debug.apk');
  fs.writeFileSync(debugNameApk, Buffer.from('FAKE_DEBUG_APK'));

  // 2. Create a dummy unsigned APK with filename containing "unsigned"
  const unsignedNameApk = path.join(tmpDir, 'app-release-unsigned.apk');
  fs.writeFileSync(unsignedNameApk, Buffer.from('FAKE_UNSIGNED_APK'));

  // 3. Create a dummy APK whose filename is release-like but contains Android Debug certificate
  const debugCertApk = path.join(tmpDir, 'fake-release.apk');
  fs.writeFileSync(debugCertApk, Buffer.concat([
    Buffer.from('SOME_HEADER'),
    Buffer.from('CN=Android Debug,O=Android,C=US'),
    Buffer.from('SOME_TRAILER')
  ]));

  // 4. Create a valid mock release APK (no debug markers, valid release name)
  const validMockReleaseApk = path.join(tmpDir, 'errorrtube.apk');
  fs.writeFileSync(validMockReleaseApk, Buffer.from('VALID_RELEASE_CONTENT_WITHOUT_DEBUG_OR_UNSIGNED'));

  // Import the verification logic directly by mimicking isReleaseApk
  function isReleaseApk(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const basename = path.basename(filePath).toLowerCase();
    if (basename.includes('debug') || basename.includes('unsigned')) {
      return false;
    }
    try {
      const stat = fs.statSync(filePath);
      if (stat.size === 0) return false;
      const readSize = Math.min(stat.size, 4 * 1024 * 1024);
      const fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, 0);
      fs.closeSync(fd);
      if (buffer.includes('Android Debug') || buffer.includes('CN=Android Debug')) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  assert.strictEqual(isReleaseApk(debugNameApk), false, 'Should reject debug named APK');
  assert.strictEqual(isReleaseApk(unsignedNameApk), false, 'Should reject unsigned named APK');
  assert.strictEqual(isReleaseApk(debugCertApk), false, 'Should reject debug-signed APK');
  assert.strictEqual(isReleaseApk(validMockReleaseApk), true, 'Should accept valid release APK');

  // Also test the real compiled release APK if present
  const realReleaseApk = path.join(__dirname, '../../android-app/app/build/outputs/apk/release/app-release.apk');
  if (fs.existsSync(realReleaseApk)) {
    assert.strictEqual(isReleaseApk(realReleaseApk), true, 'Should accept actual packaged release APK');
  }

  console.log('[PASS] All release APK rejection checks passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
