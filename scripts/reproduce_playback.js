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

async function main() {
  console.log('=== Starting Reproduction Test with Headless Chrome ===');
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=9222',
    '--autoplay-policy=no-user-gesture-required',
    '--no-sandbox',
    '--disable-gpu',
    '--window-size=1280,800',
    'http://localhost:5000'
  ];

  const chromeProc = spawn(chromePath, chromeArgs, { stdio: 'ignore' });

  // Wait for Chrome to open debugging port
  let wsUrl = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    try {
      const list = await getJson('http://127.0.0.1:9222/json/list');
      if (list && list.length > 0 && list[0].webSocketDebuggerUrl) {
        wsUrl = list[0].webSocketDebuggerUrl;
        break;
      }
    } catch {}
  }

  if (!wsUrl) {
    console.error('Failed to get WebSocket debugger URL from Chrome');
    chromeProc.kill();
    process.exit(1);
  }

  console.log('Connecting to Chrome DevTools Protocol at:', wsUrl);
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

  const consoleLogs = [];
  const exceptions = [];
  const networkLogs = [];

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
      consoleLogs.push(`[Console ${msg.params.type}] ${args}`);
      console.log(`[Browser Console ${msg.params.type}]`, args);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params.exceptionDetails;
      const desc = details.exception?.description || details.text;
      const stack = details.stackTrace?.callFrames?.map(f => `  at ${f.functionName} (${f.url}:${f.lineNumber}:${f.columnNumber})`).join('\n');
      const fullError = `${desc}\n${stack || ''}`;
      exceptions.push(fullError);
      console.error('*** [BROWSER EXCEPTION THROWN] ***\n', fullError);
    } else if (msg.method === 'Network.responseReceived') {
      const resp = msg.params.response;
      networkLogs.push(`[Network] ${resp.status} ${resp.mimeType} ${resp.url}`);
      console.log(`[Network Response] ${resp.status} ${resp.url} (mime: ${resp.mimeType}, range: ${resp.headers?.['content-range'] || 'none'})`);
    } else if (msg.method === 'Network.loadingFailed') {
      console.error(`[Network Failed] ${msg.params.errorText} for request ${msg.params.requestId}`);
    }
  };

  await new Promise((resolve) => ws.onopen = resolve);

  console.log('Enabling CDP domains...');
  await sendCommand('Page.enable');
  await sendCommand('Runtime.enable');
  await sendCommand('Network.enable');

  // Wait for React to mount and folder items to load
  console.log('Waiting for root directory to load...');
  await sleep(3000);

  // Step 1: Click the first folder collection to open it
  console.log('Navigating into first folder collection...');
  await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const folderArticle = document.querySelector('article[aria-label^="Open folder"]');
      if (folderArticle) folderArticle.click();
    })()`
  });

  // Wait for folder contents to load
  console.log('Waiting for folder files to load...');
  await sleep(3000);

  // Check the loaded videos in the folder
  const folderState = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const videoArticles = Array.from(document.querySelectorAll('article[aria-label^="Play "]')).map(a => a.getAttribute('aria-label'));
      return { videoCount: videoArticles.length, videos: videoArticles };
    })()`,
    returnByValue: true
  });
  console.log('Videos found in folder:', folderState.result.value);

  // Step 2: Click on the first video to trigger VideoPlayer!
  console.log('Clicking the first video to trigger playback...');
  const clickVideoResult = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const videoArticle = document.querySelector('article[aria-label^="Play "]');
      if (videoArticle) {
        videoArticle.click();
        return { clicked: true, label: videoArticle.getAttribute('aria-label') };
      }
      return { clicked: false, error: 'No video article found' };
    })()`,
    returnByValue: true
  });
  console.log('Play click result:', clickVideoResult.result.value);

  // Wait 6 seconds to observe VideoPlayer mounting, media requests, buffering, playback, and any errors
  console.log('Observing playback for 6 seconds...');
  for (let s = 1; s <= 6; s++) {
    await sleep(1000);
    const snap = await sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const errorBoundary = document.querySelector('.min-h-screen')?.innerText?.includes('Application Error');
        const errorMsg = document.querySelector('.min-h-screen p.font-mono')?.innerText;
        const video = document.querySelector('video');
        return {
          second: ${s},
          errorBoundary,
          errorMsg,
          videoAttached: Boolean(video),
          src: video?.src?.substring(0, 100),
          paused: video?.paused,
          currentTime: video?.currentTime,
          readyState: video?.readyState,
          networkState: video?.networkState,
          mediaError: video?.error ? { code: video.error.code, message: video.error.message } : null
        };
      })()`,
      returnByValue: true
    });
    console.log(`[Playback State @ ${s}s]:`, snap.result.value);
  }

  // Final check: Capture page state
  const finalState = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const h1s = Array.from(document.querySelectorAll('h1')).map(h => h.innerText);
      const errorBoundaryPresent = h1s.includes('Application Error');
      const errorText = document.querySelector('body')?.innerText;
      return {
        h1s,
        errorBoundaryPresent,
        errorDetails: errorBoundaryPresent ? errorText : null
      };
    })()`,
    returnByValue: true
  });

  console.log('=== Final Evaluation ===');
  console.log(JSON.stringify(finalState.result.value, null, 2));

  console.log('=== Summary of Exceptions ===');
  console.log('Total exceptions:', exceptions.length);
  exceptions.forEach((e, i) => console.log(`[Exception ${i + 1}]\n${e}`));

  ws.close();
  chromeProc.kill();
}

main().catch(err => {
  console.error('Reproduction script failed:', err);
  process.exit(1);
});
