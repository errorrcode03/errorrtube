const http = require('http');

function runTest(name, options) {
  return new Promise((resolve) => {
    const start = Date.now();
    const req = http.request({
      hostname: 'localhost',
      port: 5000,
      path: options.path,
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || 6000
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
        if (options.abortOnFirstChunk) {
          req.destroy();
          resolve({
            name,
            status: res.statusCode,
            time: Date.now() - start,
            passed: options.expectedStatus.includes(res.statusCode),
            receivedChunk: true
          });
        }
      });

      res.on('end', () => {
        resolve({
          name,
          status: res.statusCode,
          time: Date.now() - start,
          passed: options.expectedStatus.includes(res.statusCode),
          bodySnippet: data.slice(0, 100)
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ name, status: 'TIMEOUT', time: Date.now() - start, passed: false });
    });

    req.on('error', (err) => {
      if (options.abortOnFirstChunk && req.destroyed) return;
      resolve({ name, status: 'ERROR', error: err.message, passed: false });
    });

    if (options.body) req.write(options.body);
    req.end();
  });
}

async function startSuite() {
  console.log('=== STARTING AGGRESSIVE QA AUTOMATION SUITE ===\n');

  const testCases = [
    { name: '1. Health endpoint response', path: '/api/health', expectedStatus: [200] },
    { name: '2. Path traversal attack fileId', path: '/api/stream/..%2f..%2fetc%2fpasswd', expectedStatus: [400, 401, 404] },
    { name: '3. Special characters fileId', path: '/api/stream/%3Cscript%3Ealert(1)%3C%2Fscript%3E', expectedStatus: [400, 401, 404] },
    { name: '4. Non-existent fileId', path: '/api/stream/unknown_xyz_123', expectedStatus: [400, 401, 404] },
    { name: '5. Stream with ss=NaN', path: '/api/stream/189scReCnbp05DICo8RUVSDIAb_ZAYqb9?convert=true&ss=NaN', abortOnFirstChunk: true, expectedStatus: [200] },
    { name: '6. Stream with negative ss=-99', path: '/api/stream/189scReCnbp05DICo8RUVSDIAb_ZAYqb9?convert=true&ss=-99', abortOnFirstChunk: true, expectedStatus: [200] },
    { name: '7. Stream with massive ss=9999999', path: '/api/stream/189scReCnbp05DICo8RUVSDIAb_ZAYqb9?convert=true&ss=9999999', abortOnFirstChunk: true, expectedStatus: [200, 416] },
    { name: '8. History missing fileId', path: '/api/history', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentTime: 5 }), expectedStatus: [400] },
    { name: '9. History non-numeric currentTime', path: '/api/history', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId: 'test_file', currentTime: 'INVALID' }), expectedStatus: [200] },
    { name: '10. History empty body', path: '/api/history', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '', expectedStatus: [400, 500] },
    { name: '11. Subtitle non-existent', path: '/api/drive/subtitles/nonexistent_sub_id', expectedStatus: [401, 404, 500] },
    { name: '12. Thumbnail special characters', path: '/api/drive/thumbnail/%3Cimg%3E?name=%3Ctest%3E', expectedStatus: [200] },
    { name: '13. Cached Audio tracks probe', path: '/api/drive/audio-tracks/189scReCnbp05DICo8RUVSDIAb_ZAYqb9', expectedStatus: [200] },
    { name: '14. Network info endpoint', path: '/api/network', expectedStatus: [200] }
  ];

  let passedCount = 0;
  for (const tc of testCases) {
    const res = await runTest(tc.name, tc);
    const mark = res.passed ? '✓ PASS' : '✗ FAIL';
    if (res.passed) passedCount++;
    console.log(`${mark} [${res.time}ms] ${tc.name} -> Status: ${res.status}`);
  }

  console.log(`\nSequential Tests: ${passedCount}/${testCases.length} Passed`);

  console.log('\n--- Running Concurrent Blast Test (20 parallel requests) ---');
  const blastPromises = Array.from({ length: 20 }, (_, idx) => {
    return runTest(`Blast #${idx + 1}`, {
      path: '/api/drive/audio-tracks/189scReCnbp05DICo8RUVSDIAb_ZAYqb9',
      expectedStatus: [200]
    });
  });

  const blastStart = Date.now();
  const blastResults = await Promise.all(blastPromises);
  const blastDuration = Date.now() - blastStart;
  const blastSuccess = blastResults.filter(r => r.passed).length;
  console.log(`Blast Results: ${blastSuccess}/20 succeeded in ${blastDuration}ms (Avg ${Math.round(blastDuration / 20)}ms per request)`);

  console.log('\n=== SUITE COMPLETED ===');
}

startSuite();
