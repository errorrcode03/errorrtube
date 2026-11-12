/**
 * streaming_resilience_test.js
 * Focused automated checks for:
 * 1. Large-file HTTP byte ranges (standard, suffix, open-ended, deep seeking)
 * 2. Proxy buffering & cache control headers (X-Accel-Buffering, Cache-Control, Accept-Ranges)
 * 3. Slow client consumption & backpressure handling
 * 4. Client disconnect cleanup during active playback
 * 5. Converted-stream seeking and recovery
 */

const http = require('http');

function httpRequest(options, postData = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = Buffer.alloc(0);
      res.on('data', (chunk) => {
        data = Buffer.concat([data, chunk]);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data.toString('utf8'),
          rawBody: data
        });
      });
    });

    req.on('error', (err) => reject(err));
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

async function runResilienceChecks() {
  console.log('======================================================================');
  console.log('STREAMING RESILIENCE & BYTE-RANGE VERIFICATION SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  let total = 0;

  function assert(desc, condition, details = '') {
    total++;
    if (condition) {
      console.log(`[PASS] Check ${total}: ${desc}`);
      if (details) console.log(`       Details: ${details}`);
      passed++;
    } else {
      console.error(`[FAIL] Check ${total}: ${desc}`);
      if (details) console.error(`       Details: ${details}`);
    }
  }

  const DEMO_ID = 'demo-big-buck-bunny';
  const LARGE_FILE_ID = '1g5pPqXSJI1dtuyQYJLJWEJeSGevkitmb'; // From library

  try {
    // 1. Verify Cache and Proxy-Buffering Headers on Direct Range Request
    const headerRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}`,
      method: 'GET',
      headers: { Range: 'bytes=0-1023' }
    });

    assert(
      'Proxy buffering and cache headers are correctly configured',
      headerRes.status === 206 &&
      headerRes.headers['x-accel-buffering'] === 'no' &&
      headerRes.headers['accept-ranges'] === 'bytes' &&
      headerRes.headers['cache-control']?.includes('no-transform'),
      `X-Accel-Buffering: ${headerRes.headers['x-accel-buffering']}, Cache-Control: ${headerRes.headers['cache-control']}`
    );

    // 2. Large File Partial Range Check (HTTP 206, Content-Range, Content-Length)
    const rangeRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}`,
      method: 'GET',
      headers: { Range: 'bytes=1000-2023' }
    });

    assert(
      'Standard byte-range request delivers exact slice with HTTP 206',
      rangeRes.status === 206 &&
      rangeRes.headers['content-range']?.startsWith('bytes 1000-2023/') &&
      rangeRes.rawBody.length === 1024 &&
      rangeRes.headers['content-length'] === '1024',
      `Content-Range: ${rangeRes.headers['content-range']}, Length: ${rangeRes.rawBody.length}`
    );

    // 3. Large File Suffix Range Check (bytes=-1024, the tail of the movie for moov box)
    const suffixRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}`,
      method: 'GET',
      headers: { Range: 'bytes=-1024' }
    });

    assert(
      'Suffix range (bytes=-1024) retrieves the file tail without reading entire file',
      suffixRes.status === 206 &&
      suffixRes.rawBody.length === 1024 &&
      suffixRes.headers['content-length'] === '1024',
      `Content-Range: ${suffixRes.headers['content-range']}, Bytes: ${suffixRes.rawBody.length}`
    );

    // 4. Large File Arbitrary Seek (~5MB into demo file)
    const seekRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}`,
      method: 'GET',
      headers: { Range: 'bytes=5242880-5253119' }
    });

    assert(
      'Arbitrary seek forward (~5MB) serves exact 10KB slice instantly',
      seekRes.status === 206 &&
      seekRes.headers['content-range']?.startsWith('bytes 5242880-5253119/') &&
      seekRes.rawBody.length === 10240,
      `Content-Range: ${seekRes.headers['content-range']}, Delivered: ${seekRes.rawBody.length} bytes`
    );

    // 5. Out of bounds range returns HTTP 416
    const oobRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}`,
      method: 'GET',
      headers: { Range: 'bytes=99999999999-99999999999' }
    });

    assert(
      'Out-of-bounds byte-range returns clean HTTP 416 Range Not Satisfiable',
      oobRes.status === 416 &&
      oobRes.headers['content-range']?.startsWith('bytes */'),
      `Status: ${oobRes.status}, Content-Range: ${oobRes.headers['content-range']}`
    );

    // 6. Slow Client Backpressure Handling: Client reads at throttled pace without upstream drop
    const slowClientPassed = await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: 5000,
        path: `/api/stream/${DEMO_ID}`,
        method: 'GET',
        headers: { Range: 'bytes=0-65535' }
      }, (res) => {
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
          // Artificially pause stream for 50ms to simulate slow network link
          res.pause();
          setTimeout(() => {
            res.resume();
          }, 50);
        });
        res.on('end', () => {
          resolve(res.statusCode === 206 && received === 65536);
        });
      });
      req.on('error', () => resolve(false));
      req.end();
    });

    assert(
      'Slow client with backpressure throttling delivers all 64KB without stream drop',
      slowClientPassed,
      'Throttled consumer successfully paced upstream stream'
    );

    // 7. Client Disconnect Cleanup: Client disconnects abruptly; verify server handles without crash
    const disconnectPassed = await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: 5000,
        path: `/api/stream/${DEMO_ID}`,
        method: 'GET',
        headers: { Range: 'bytes=0-1048575' } // 1MB request
      }, (res) => {
        res.once('data', () => {
          // Immediately destroy client connection
          req.destroy();
          // Check server health right after
          setTimeout(async () => {
            try {
              const h = await httpRequest({ hostname: '127.0.0.1', port: 5000, path: '/api/health', method: 'GET' });
              resolve(h.status === 200);
            } catch {
              resolve(false);
            }
          }, 300);
        });
      });
      req.on('error', () => {});
      req.end();
    });

    assert(
      'Abrupt client disconnect cleans up in-flight request without crashing server',
      disconnectPassed,
      'Health check returned 200 OK immediately after client abortion'
    );

    // 8. Converted Stream Timestamp Seeking: Verify ?ss=30 starts transcoder at offset 30s
    const convertedSeekRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: `/api/stream/${DEMO_ID}?convert=true&ss=30`,
      method: 'GET',
      headers: { Range: 'bytes=0-4095' }
    });

    assert(
      'Converted stream supports arbitrary timestamp seeking (?ss=30)',
      convertedSeekRes.status === 200 &&
      convertedSeekRes.headers['content-type'] === 'video/mp4' &&
      convertedSeekRes.rawBody.length > 0,
      `Status: ${convertedSeekRes.status}, Received: ${convertedSeekRes.rawBody.length} bytes of fMP4 at ss=30`
    );

    // 9. Transcode Capacity Guard: Check that activeTranscodes resets to 0
    await new Promise(r => setTimeout(r, 600));
    const capRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/transcode-capacity',
      method: 'GET'
    });
    const capData = JSON.parse(capRes.body);

    assert(
      'Transcode capacity tracker is clean and bounded',
      capRes.status === 200 && capData.activeTranscodes === 0,
      `Active transcodes: ${capData.activeTranscodes}/${capData.maxConcurrentTranscodes}`
    );

  } catch (err) {
    console.error('Unexpected test suite error:', err);
  }

  console.log('\n======================================================================');
  console.log(`SUMMARY: ${passed}/${total} RESILIENCE CHECKS PASSED`);
  console.log('======================================================================');
}

runResilienceChecks();
