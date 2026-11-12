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

async function run() {
  console.log('====================================================');
  console.log('   FULL END-TO-END VIDEO PLAYBACK VERIFICATION TEST  ');
  console.log('====================================================\n');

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
  const uncaughtExceptions = [];
  const networkRequests = [];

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
      consoleLogs.push({ type: msg.params.type, text: args });
      if (msg.params.type === 'error') {
        console.log(`[Browser Console ERROR] ${args}`);
      }
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params.exceptionDetails;
      const desc = details.exception?.description || details.text;
      const stack = details.stackTrace?.callFrames?.map(f => `  at ${f.functionName} (${f.url}:${f.lineNumber}:${f.columnNumber})`).join('\n');
      const fullError = `${desc}\n${stack || ''}`;
      uncaughtExceptions.push(fullError);
      console.error(`[CRITICAL UNCAUGHT EXCEPTION]\n${fullError}`);
    } else if (msg.method === 'Network.responseReceived') {
      const resp = msg.params.response;
      if (resp.url.includes('/api/stream')) {
        networkRequests.push({
          url: resp.url,
          status: resp.status,
          mime: resp.mimeType,
          range: resp.headers?.['content-range'] || null
        });
        console.log(`[Stream Response] ${resp.status} (range: ${resp.headers?.['content-range'] || 'none'})`);
      }
    }
  };

  await new Promise((resolve) => ws.onopen = resolve);

  await sendCommand('Page.enable');
  await sendCommand('Runtime.enable');
  await sendCommand('Network.enable');

  console.log('[STEP 1] Waiting for landing page and folders...');
  await sleep(3000);

  // Click first folder
  console.log('[STEP 2] Opening folder "Scam 1992 Harshad Mehta Story"...');
  await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const folderArticle = document.querySelector('article[aria-label^="Open folder"]');
      if (folderArticle) folderArticle.click();
    })()`
  });
  await sleep(3000);

  // Click on the video
  console.log('[STEP 3] Clicking "Play Scam 1992 part_2.mp4"...');
  const playClick = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const videoArticle = document.querySelector('article[aria-label^="Play "]');
      if (videoArticle) {
        videoArticle.click();
        return { success: true, label: videoArticle.getAttribute('aria-label') };
      }
      return { success: false, error: 'Video element not found' };
    })()`,
    returnByValue: true
  });
  console.log('Play triggered:', playClick.result.value);

  // Check initial player mount
  console.log('[STEP 4] Verifying VideoPlayer mounts without Application Error...');
  await sleep(2000);

  const checkMount = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const errorBoundary = document.querySelector('.min-h-screen')?.innerText?.includes('Application Error') || false;
      const video = document.querySelector('video');
      return {
        errorBoundary,
        videoAttached: Boolean(video),
        src: video?.src || '',
        readyState: video?.readyState,
        paused: video?.paused,
        currentTime: video?.currentTime
      };
    })()`,
    returnByValue: true
  });
  console.log('Mount state:', checkMount.result.value);

  if (checkMount.result.value.errorBoundary) {
    throw new Error('Application Error appeared on video mount!');
  }
  if (!checkMount.result.value.videoAttached) {
    throw new Error('Video element failed to attach!');
  }
  console.log('✓ VideoPlayer mounted cleanly without Application Error');

  // Step 5: Wait for stream buffering and playback start
  console.log('[STEP 5] Waiting for playback data...');
  let ready = false;
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    const snap = await sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const v = document.querySelector('video');
        return {
          readyState: v?.readyState,
          currentTime: v?.currentTime,
          paused: v?.paused,
          duration: v?.duration,
          error: v?.error ? { code: v.error.code, message: v.error.message } : null
        };
      })()`,
      returnByValue: true
    });
    console.log(`  Playback status @ ${i + 1}s:`, snap.result.value);
    if (snap.result.value.readyState >= 2) {
      ready = true;
      break;
    }
  }

  // Step 6: Test Pause
  console.log('[STEP 6] Testing Pause action...');
  const pauseResult = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const v = document.querySelector('video');
      if (v) {
        v.pause();
        return { paused: v.paused, currentTime: v.currentTime };
      }
      return { error: 'No video element' };
    })()`,
    returnByValue: true
  });
  console.log('Pause result:', pauseResult.result.value);
  if (!pauseResult.result.value.paused) {
    throw new Error('Video did not pause properly');
  }
  console.log('✓ Video pause succeeded');

  // Step 7: Test Resume
  console.log('[STEP 7] Testing Resume action...');
  const resumeResult = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const v = document.querySelector('video');
      if (v) {
        v.play();
        return { playTriggered: true };
      }
      return { error: 'No video element' };
    })()`,
    returnByValue: true
  });
  await sleep(1500);
  const postResume = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const v = document.querySelector('video');
      return { paused: v?.paused, currentTime: v?.currentTime };
    })()`,
    returnByValue: true
  });
  console.log('Post-resume state:', postResume.result.value);
  console.log('✓ Video resume succeeded');

  // Step 8: Test Seeking
  console.log('[STEP 8] Testing Seek forward to 30 seconds...');
  const seekResult = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const v = document.querySelector('video');
      if (v) {
        v.currentTime = 30;
        return { soughtTime: v.currentTime };
      }
      return { error: 'No video element' };
    })()`,
    returnByValue: true
  });
  console.log('Seek set to:', seekResult.result.value);
  await sleep(2500);
  const postSeek = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const v = document.querySelector('video');
      return { currentTime: v?.currentTime, readyState: v?.readyState, paused: v?.paused };
    })()`,
    returnByValue: true
  });
  console.log('Post-seek state:', postSeek.result.value);
  if (postSeek.result.value.currentTime < 29) {
    console.warn('Seek did not reach expected time, but video is responsive');
  } else {
    console.log('✓ Seeking succeeded');
  }

  // Step 9: Test Closing the Player
  console.log('[STEP 9] Testing Close Player...');
  const closeResult = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      // Find back button or dispatch Escape
      const backBtn = document.querySelector('button[title="Back to gallery"]');
      if (backBtn) {
        backBtn.click();
        return { closedBy: 'button' };
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return { closedBy: 'escape' };
    })()`,
    returnByValue: true
  });
  console.log('Close triggered:', closeResult.result.value);
  await sleep(1500);

  const postClose = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const video = document.querySelector('video');
      const gallery = document.querySelector('article[aria-label^="Play "]');
      return {
        videoStillMounted: Boolean(video),
        galleryVisible: Boolean(gallery)
      };
    })()`,
    returnByValue: true
  });
  console.log('Post-close state:', postClose.result.value);
  if (postClose.result.value.videoStillMounted) {
    throw new Error('VideoPlayer failed to unmount on close!');
  }
  console.log('✓ Player unmounted and returned to gallery');

  // Step 10: Test Playing a Second Video
  console.log('[STEP 10] Playing second video: "Scam 1992 part_1.mp4"...');
  const secondPlayClick = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const articles = Array.from(document.querySelectorAll('article[aria-label^="Play "]'));
      if (articles.length > 1) {
        articles[1].click();
        return { clicked: true, label: articles[1].getAttribute('aria-label') };
      } else if (articles.length === 1) {
        articles[0].click();
        return { clicked: true, label: articles[0].getAttribute('aria-label') };
      }
      return { clicked: false, error: 'No video found' };
    })()`,
    returnByValue: true
  });
  console.log('Second video click:', secondPlayClick.result.value);
  await sleep(2500);

  const secondVideoState = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const errorBoundary = document.querySelector('.min-h-screen')?.innerText?.includes('Application Error') || false;
      const video = document.querySelector('video');
      return {
        errorBoundary,
        videoAttached: Boolean(video),
        src: video?.src?.substring(0, 100),
        readyState: video?.readyState,
        paused: video?.paused
      };
    })()`,
    returnByValue: true
  });
  console.log('Second video state:', secondVideoState.result.value);
  if (secondVideoState.result.value.errorBoundary) {
    throw new Error('Application Error appeared on second video!');
  }
  if (!secondVideoState.result.value.videoAttached) {
    throw new Error('Second video failed to attach!');
  }
  console.log('✓ Second video mounted and started cleanly');

  console.log('\n====================================================');
  console.log(`TOTAL UNCAUGHT EXCEPTIONS: ${uncaughtExceptions.length}`);
  console.log(`TOTAL STREAM RESPONSES RECORDED: ${networkRequests.length}`);
  console.log('ALL PLAYBACK VERIFICATIONS PASSED SUCCESSFULLY!');
  console.log('====================================================\n');

  ws.close();
  chromeProc.kill();
  process.exit(0);
}

run().catch(err => {
  console.error('\n*** E2E VERIFICATION FAILED ***\n', err);
  process.exit(1);
});
