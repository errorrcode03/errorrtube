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
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

function phoneRequest(options, postData = null) {
  return httpRequest({
    ...options,
    headers: {
      Host: '192.168.0.55:5000',
      Origin: 'http://192.168.0.55:5000',
      ...(options.headers || {})
    }
  }, postData);
}

async function runVerification() {
  console.log('======================================================');
  console.log('MOBILE PAIRING & VIDEO STREAMING VERIFICATION SUITE');
  console.log('======================================================\n');

  let passed = 0;
  let total = 0;

  function assert(desc, condition, details = '') {
    total++;
    if (condition) {
      console.log(`[PASS] Test ${total}: ${desc}`);
      if (details) console.log(`       Details: ${details}`);
      passed++;
    } else {
      console.error(`[FAIL] Test ${total}: ${desc}`);
      if (details) console.error(`       Details: ${details}`);
    }
  }

  try {
    // 1. Host issues one link on demand. Network status polling is read-only.
    const netRes = await httpRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/pair/generate',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { network: 'lan' });
    const netData = JSON.parse(netRes.body);
    const pairCode = netData.pairCode;
    assert(
      'Host-only pairing endpoint returns a process-lifetime link',
      netRes.status === 200 && Boolean(pairCode) && netData.expiresAt === null && /#pair=/.test(netData.clientUrl),
      `QR available: ${Boolean(netData.qrCodeDataUrl)}, lifetime: ${netData.lifetime}`
    );

    // 2. Phone claims the pairing code
    const claimRes = await phoneRequest(
      {
        hostname: '127.0.0.1',
        port: 5000,
        path: '/api/pair/claim',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      },
      { pairCode }
    );
    const claimData = JSON.parse(claimRes.body);
    const setCookie = claimRes.headers['set-cookie'] ? claimRes.headers['set-cookie'].join('; ') : '';
    assert(
      'Phone browser claims link and receives an HttpOnly cookie',
      claimRes.status === 200 && claimData.success && !Object.hasOwn(claimData, 'deviceToken') && /errorrtube_device=/.test(setCookie) && /httponly/i.test(setCookie),
      `Cookie attributes: ${setCookie.split(';').slice(1).join(';').trim()}`
    );

    const cookie = setCookie.split(';')[0];

    // 3. One-time use protection: claim same pairing code again -> MUST FAIL
    const replayRes = await phoneRequest(
      {
        hostname: '127.0.0.1',
        port: 5000,
        path: '/api/pair/claim',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      },
      { pairCode }
    );
    assert(
      'Pairing code cannot be reused (one-time protection)',
      replayRes.status === 400 || replayRes.status === 401,
      `Replay status: ${replayRes.status}, Body: ${replayRes.body.trim()}`
    );

    // 4. Session endpoint recognizes paired phone
    const sessionRes = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/session',
      method: 'GET',
      headers: { Cookie: cookie }
    });
    const sessionData = JSON.parse(sessionRes.body);
    assert(
      'Session endpoint recognizes paired phone (isPaired: true)',
      sessionRes.status === 200 && sessionData.isPaired === true && Boolean(sessionData.userEmail),
      `isPaired: ${sessionData.isPaired}, userEmail: ${sessionData.userEmail}`
    );

    // 5. Native <video> byte-range request for demo stream (HTTP 206)
    const streamRes = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/stream/demo-big-buck-bunny',
      method: 'GET',
      headers: {
        'Range': 'bytes=0-1023',
        Cookie: cookie
      }
    });
    assert(
      'Demo video streams over HTTP 206 Partial Content with byte ranges',
      streamRes.status === 206 && streamRes.headers['content-range']?.startsWith('bytes 0-1023/') && streamRes.rawBody.length === 1024,
      `Status: ${streamRes.status}, Content-Range: ${streamRes.headers['content-range']}, Length: ${streamRes.rawBody.length} bytes`
    );

    // 6. Native <video> seek request (offset bytes 5,000,000 - 5,010,239)
    const seekRes = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/stream/demo-big-buck-bunny',
      method: 'GET',
      headers: {
        'Range': 'bytes=5000000-5010239',
        Cookie: cookie
      }
    });
    assert(
      'Video seeking forwards correct Content-Range and bytes',
      seekRes.status === 206 && seekRes.headers['content-range']?.startsWith('bytes 5000000-5010239/') && seekRes.rawBody.length === 10240,
      `Status: ${seekRes.status}, Content-Range: ${seekRes.headers['content-range']}, Chunk size: ${seekRes.rawBody.length} bytes`
    );

    // 7. Cookie-based authentication for native <video> stream
    const cookieStreamRes = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/stream/demo-tears-of-steel',
      method: 'GET',
      headers: {
        'Range': 'bytes=0-2047',
        Cookie: cookie
      }
    });
    assert(
      'Cookie-based stream authentication works for native <video>',
      cookieStreamRes.status === 206 && cookieStreamRes.rawBody.length === 2048,
      `Status: ${cookieStreamRes.status}, Content-Type: ${cookieStreamRes.headers['content-type']}, Bytes: ${cookieStreamRes.rawBody.length}`
    );

    // 8. Stream error handling: Non-existent demo video returns 404 cleanly
    const notFoundStream = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/stream/demo-nonexistent',
      method: 'GET',
      headers: { Cookie: cookie }
    });
    assert(
      'Stream error for missing file returns clean 404 JSON error instead of hang',
      notFoundStream.status === 404,
      `Status: ${notFoundStream.status}, Body: ${notFoundStream.body.trim()}`
    );

    // 9. Unpaired/unauthorized LAN device requesting non-demo stream -> MUST RETURN 401
    const unauthStream = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/stream/1tIMO9yrH2EO1CbG6xLCTYeb6aIQ8tIiU',
      method: 'GET',
      headers: {
      }
    });
    assert(
      'Unpaired LAN client is rejected with HTTP 401 Unauthorized for Drive stream',
      unauthStream.status === 401,
      `Status: ${unauthStream.status}, Body: ${unauthStream.body.trim()}`
    );

    // 10. Watch history spoofing prevention: LAN client sending spoofed userEmail
    const historyRes = await phoneRequest(
      {
        hostname: '127.0.0.1',
        port: 5000,
        path: '/api/history',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie
        }
      },
      {
        fileId: 'demo-bbb',
        currentTime: 42,
        duration: 60,
        progress: 70,
        watched: false,
        userEmail: 'attacker@evil.com' // Spoofed email attempt
      }
    );
    const histData = JSON.parse(historyRes.body);
    assert(
      'Watch history write binds to authoritative session userEmail, rejecting spoofing',
      historyRes.status === 200 && histData.userEmail !== 'attacker@evil.com',
      `Saved under email: ${histData.userEmail}`
    );

    // 11. Unpair device
    const unpairRes = await phoneRequest(
      {
        hostname: '127.0.0.1',
        port: 5000,
        path: '/api/pair/unpair',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie
        }
      },
      {}
    );
    const unpairData = JSON.parse(unpairRes.body);
    assert(
      'Phone device unpairs successfully',
      unpairRes.status === 200 && unpairData.success === true,
      `Status: ${unpairRes.status}, Body: ${unpairRes.body.trim()}`
    );

    // 12. Unpaired device token is now revoked
    const revokedSession = await phoneRequest({
      hostname: '127.0.0.1',
      port: 5000,
      path: '/api/session',
      method: 'GET',
      headers: { Cookie: cookie }
    });
    const revokedData = JSON.parse(revokedSession.body);
    assert(
      'Revoked browser cookie can no longer access paired session',
      revokedSession.status === 401,
      `Status: ${revokedSession.status}, code: ${revokedData.code}`
    );

    console.log(`\n======================================================`);
    console.log(`VERIFICATION COMPLETE: ${passed}/${total} TESTS PASSED`);
    console.log(`======================================================`);

    if (passed === total) {
      process.exit(0);
    } else {
      process.exit(1);
    }
  } catch (err) {
    console.error('Verification error:', err);
    process.exit(1);
  }
}

runVerification();
