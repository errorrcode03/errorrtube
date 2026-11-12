const { spawn } = require('child_process');
const http = require('http');

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function verifyPlayback() {
  console.log('======================================================');
  console.log('VERIFYING VIDEO PLAYBACK ON LOCALHOST');
  console.log('======================================================');

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=9223',
    '--no-sandbox',
    '--disable-gpu',
    '--window-size=1280,800',
    'about:blank'
  ];

  const chromeProc = spawn(chromePath, chromeArgs, { stdio: 'ignore' });

  let wsUrl = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    try {
      const list = await getJson('http://127.0.0.1:9223/json/list');
      if (list && list.length > 0 && list[0].webSocketDebuggerUrl) {
        wsUrl = list[0].webSocketDebuggerUrl;
        break;
      }
    } catch {}
  }

  if (!wsUrl) {
    console.error('Failed to get WebSocket debugger URL from Chrome');
    chromeProc.kill();
    return;
  }

  const ws = new WebSocket(wsUrl);
  let idCounter = 1;
  const pendingRequests = new Map();

  function sendCommand(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = idCounter++;
      pendingRequests.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  const networkRequests = [];
  const uncaughtExceptions = [];
  const consoleLogs = [];

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pendingRequests.has(msg.id)) {
      const { resolve, reject } = pendingRequests.get(msg.id);
      pendingRequests.delete(msg.id);
      if (msg.error) reject(msg.error);
      else resolve(msg.result);
      return;
    }

    if (msg.method === 'Runtime.consoleAPICalled') {
      const args = (msg.params.args || []).map(a => a.value || a.description || JSON.stringify(a)).join(' ');
      consoleLogs.push(`[${msg.params.type}] ${args}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params.exceptionDetails;
      const desc = details.exception?.description || details.text;
      uncaughtExceptions.push(desc);
    } else if (msg.method === 'Network.responseReceived') {
      networkRequests.push({
        url: msg.params.response.url,
        status: msg.params.response.status,
        mimeType: msg.params.response.mimeType,
        headers: msg.params.response.headers
      });
    }
  };

  await new Promise((resolve) => ws.onopen = resolve);
  await sendCommand('Page.enable');
  await sendCommand('Runtime.enable');
  await sendCommand('Network.enable');

  console.log('1. Navigating to http://localhost:5000...');
  await sendCommand('Page.navigate', { url: 'http://localhost:5000/' });
  await sleep(2500);

  // Check if error boundary is present
  const checkBoundary = await sendCommand('Runtime.evaluate', {
    expression: 'document.body.innerText.includes("Application Error")',
    returnByValue: true
  });
  console.log('2. Error Boundary on page load:', checkBoundary.result.value ? 'CRASH DETECTED' : 'CLEAN (No crash)');

  // Play a demo video directly via the video player flow
  console.log('3. Triggering demo video playback in client...');
  const playEval = await sendCommand('Runtime.evaluate', {
    expression: `(async () => {
      // Find any playable video or test with HTML5 video element pointing to /api/stream/demo-big-buck-bunny
      const v = document.createElement('video');
      v.src = '/api/stream/demo-big-buck-bunny';
      v.muted = true;
      document.body.appendChild(v);
      try {
        await v.play();
        return { success: true, duration: v.duration, paused: v.paused, readyState: v.readyState };
      } catch (err) {
        return { success: false, error: err.message };
      }
    })()`,
    awaitPromise: true,
    returnByValue: true
  });
  console.log('4. Playback result:', playEval.result.value);

  await sleep(1500);

  const streamReqs = networkRequests.filter(r => r.url.includes('/api/stream/'));
  console.log('5. Stream network requests captured:', streamReqs.map(r => ({ url: r.url, status: r.status, mimeType: r.mimeType })));
  console.log('6. Uncaught exceptions:', uncaughtExceptions);

  ws.close();
  chromeProc.kill();

  if (!checkBoundary.result.value && playEval.result.value?.success && uncaughtExceptions.length === 0) {
    console.log('\n[PASS] Video playback verified successfully on localhost with 0 errors!');
  } else {
    console.error('\n[FAIL] Playback verification encountered issues.');
    process.exit(1);
  }
}

verifyPlayback().catch(err => {
  console.error(err);
  process.exit(1);
});
