const assert = require('assert');
const http = require('http');
const express = require('express');
const { Readable } = require('stream');
const { app, __test } = require('../index');

function requestJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, data });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function run() {
  console.log('--- Playback Drive error diagnostics regression tests ---');

  // The bounded error-body reader must recover Google's reason from the same
  // Readable shape axios exposes for a failed streaming request.
  const streamBody = Readable.from([Buffer.from(JSON.stringify({
    error: {
      code: 403,
      message: 'The download quota has been exceeded. key=AIzaSHOULD_NOT_LEAK',
      errors: [{ reason: 'downloadQuotaExceeded' }]
    }
  }))]);
  const captured = await __test.captureDriveErrorDetails({
    message: 'Request failed with status code 403',
    response: { status: 403, data: streamBody }
  });
  assert.strictEqual(captured.reason, 'downloadQuotaExceeded');
  assert.ok(captured.message.includes('download quota'));
  assert.ok(!captured.message.includes('AIzaSHOULD_NOT_LEAK'), 'error message must be sanitized');
  console.log('  ✓ streaming Drive error body captured with sanitized reason');

  assert.strictEqual(__test.shouldInvalidateDriveToken(401, ''), true);
  assert.strictEqual(__test.shouldInvalidateDriveToken(403, ''), true);
  assert.strictEqual(__test.shouldInvalidateDriveToken(403, 'authError'), true);
  assert.strictEqual(__test.shouldInvalidateDriveToken(403, 'downloadQuotaExceeded'), false);
  assert.strictEqual(__test.shouldInvalidateDriveToken(403, 'insufficientFilePermissions'), false);
  console.log('  ✓ only auth-like Drive failures invalidate the shared credential cache');

  const quota = __test.mapDriveError({
    response: {
      status: 403,
      data: { error: { message: 'quota', errors: [{ reason: 'downloadQuotaExceeded' }] } }
    }
  }, 'quota-test');
  assert.strictEqual(quota.status, 429);
  assert.strictEqual(quota.body.code, 'RATE_LIMIT_EXCEEDED');
  assert.strictEqual(quota.body.reason, 'downloadQuotaExceeded');
  assert.strictEqual(quota.body.upstreamStatus, 403);

  const permission = __test.mapDriveError({
    response: {
      status: 403,
      data: { error: { message: 'denied', errors: [{ reason: 'insufficientFilePermissions' }] } }
    }
  }, 'permission-test');
  assert.strictEqual(permission.status, 403);
  assert.strictEqual(permission.body.code, 'DRIVE_PERMISSION_DENIED');
  assert.strictEqual(permission.body.reason, 'insufficientFilePermissions');
  console.log('  ✓ Drive quota and permission denials return distinct real causes');

  const headerRes = { setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, headers: {} };
  __test.applyStreamFailureHeaders(headerRes, {
    status: 403,
    code: 'DRIVE_PERMISSION_DENIED',
    message: 'Drive denied the file “example” 😀'
  });
  assert.strictEqual(headerRes.headers['x-errorrtube-error-code'], 'DRIVE_PERMISSION_DENIED');
  assert.ok(/^[\x20-\x7E]*$/.test(headerRes.headers['x-errorrtube-error-message']), 'diagnostic header must be ASCII-safe');
  assert.ok(headerRes.headers['x-errorrtube-error-message'].includes('Drive denied the file'));
  console.log('  ✓ playback diagnostic headers stay safe for every Drive message');

  const denial = __test.inspectInternalLoopbackRequest({
    headers: { host: '127.0.0.1:5000' },
    hostname: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' }
  });
  assert.strictEqual(denial.clientLoopback, true);
  assert.strictEqual(denial.hostnameTrusted, true);
  assert.strictEqual(denial.internalHeaderPresent, false);
  assert.strictEqual(denial.trusted, false);
  const forwarded = __test.inspectInternalLoopbackRequest({
    headers: { host: 'errorrtube.in', 'x-forwarded-host': 'errorrtube.in' },
    hostname: 'errorrtube.in',
    socket: { remoteAddress: '127.0.0.1' }
  });
  assert.strictEqual(forwarded.hostnameTrusted, false);
  assert.strictEqual(forwarded.trusted, false);

  const token = 'focused-test-internal-token';
  const allowedWithToken = __test.inspectInternalLoopbackRequest({
    headers: { host: '127.0.0.1:5000', 'x-errorrtube-internal': token },
    hostname: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' }
  }, token);
  assert.strictEqual(allowedWithToken.internalHeaderMatches, true);
  assert.strictEqual(allowedWithToken.proxyHeadersPresent, false);
  assert.strictEqual(allowedWithToken.trusted, true);

  const forwardedWithToken = __test.inspectInternalLoopbackRequest({
    headers: {
      host: '127.0.0.1:5000',
      'x-errorrtube-internal': token,
      'x-forwarded-for': '203.0.113.10'
    },
    hostname: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' }
  }, token);
  assert.strictEqual(forwardedWithToken.internalHeaderMatches, true);
  assert.strictEqual(forwardedWithToken.proxyHeadersPresent, true);
  assert.strictEqual(forwardedWithToken.trusted, false);
  console.log('  ✓ internal proxy denial diagnostics identify loopback/header failures');

  const upstream = http.createServer((req, res) => {
    if (req.url.includes('range')) {
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-9/100',
        'Content-Length': '10',
        'Accept-Ranges': 'bytes'
      });
      return res.end('0123456789');
    }
    const quotaError = req.url.includes('quota');
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        code: 403,
        message: quotaError ? 'download quota exceeded key=AIzaSHOULD_NOT_LEAK' : 'insufficient permissions',
        errors: [{ reason: quotaError ? 'downloadQuotaExceeded' : 'insufficientFilePermissions' }]
      }
    }));
  });
  const upstreamPort = await listen(upstream);

  const isolated = express();
  isolated.get('/stream/:fileId', (req, res) => __test.streamMediaWithUpstreamRecovery({
    fileId: req.params.fileId,
    req,
    res,
    driveUrl: `http://127.0.0.1:${upstreamPort}/${req.query.mode}`,
    apiKey: null,
    token: null,
    isInternalProxy: true
  }));
  const isolatedHttpServer = http.createServer(isolated);
  const isolatedServer = await listen(isolatedHttpServer);

  try {
    const quotaRes = await requestJson(isolatedServer, '/stream/quota-file?mode=quota');
    assert.strictEqual(quotaRes.status, 429);
    assert.strictEqual(quotaRes.data.code, 'RATE_LIMIT_EXCEEDED');
    assert.strictEqual(quotaRes.headers['x-errorrtube-drive-reason'], 'downloadQuotaExceeded');
    assert.strictEqual(quotaRes.headers['x-errorrtube-upstream-status'], '403');
    assert.ok(!quotaRes.raw.includes('AIzaSHOULD_NOT_LEAK'));

    const permissionRes = await requestJson(isolatedServer, '/stream/permission-file?mode=permission');
    assert.strictEqual(permissionRes.status, 403);
    assert.strictEqual(permissionRes.data.code, 'DRIVE_PERMISSION_DENIED');
    assert.strictEqual(permissionRes.headers['x-errorrtube-drive-reason'], 'insufficientFilePermissions');
    console.log('  ✓ internal proxy forwards quota/permission causes to callers');

    const rangeRes = await requestJson(isolatedServer, '/stream/range-file?mode=range');
    assert.strictEqual(rangeRes.status, 206);
    assert.strictEqual(rangeRes.raw, '0123456789');
    assert.strictEqual(rangeRes.headers['content-range'], 'bytes 0-9/100');
    console.log('  ✓ authorized byte-range streaming remains functional');

    // Recorded upstream failures must override FFmpeg's generic 502 for the
    // outer converted stream while retaining the real HTTP status.
    __test.recordUpstreamFailureForFile('converted-file', {
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Google Drive download quota reached',
      message: 'Google Drive has exhausted its download quota for this file or the owner account.',
      reason: 'downloadQuotaExceeded',
      upstreamStatus: 403
    });
    const reported = __test.resolvePlaybackFailureFromUpstream('converted-file', {
      status: 502,
      code: 'TRANSCODE_FAILED',
      error: 'Transcode failed',
      message: 'FFmpeg could not start the converted stream (exit-1).'
    });
    assert.strictEqual(reported.status, 429);
    assert.strictEqual(reported.code, 'RATE_LIMIT_EXCEEDED');
    assert.strictEqual(reported.reason, 'downloadQuotaExceeded');
    console.log('  ✓ converted playback reports the upstream cause instead of a generic 502');

    const plainHttpServer = http.createServer(app);
    const plainServer = await listen(plainHttpServer);
    try {
      const denied = await requestJson(plainServer, '/api/drive-stream-proxy/abc123');
      assert.strictEqual(denied.status, 403);
      assert.strictEqual(denied.data.code, 'INTERNAL_PROXY_DENIED');
      assert.strictEqual(denied.headers['x-errorrtube-error-code'], 'INTERNAL_PROXY_DENIED');
      console.log('  ✓ local internal-proxy rejection is distinguishable from a Drive failure');
    } finally {
      await new Promise((resolve) => plainHttpServer.close(resolve));
    }
  } finally {
    await new Promise((resolve) => isolatedHttpServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }

  console.log('\nAll playback Drive error regression tests passed.');
  process.exit(0);
}

run().catch((err) => {
  console.error('Playback diagnostics test failed:', err);
  process.exit(1);
});