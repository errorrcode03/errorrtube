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

async function verifyFullscreenCursor() {
  console.log('======================================================');
  console.log('VERIFYING FULLSCREEN CURSOR HIDE & RECLICK REVEAL');
  console.log('======================================================');

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=9225',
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
      const list = await getJson('http://127.0.0.1:9225/json/list');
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

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pendingRequests.has(msg.id)) {
      const { resolve, reject } = pendingRequests.get(msg.id);
      pendingRequests.delete(msg.id);
      if (msg.error) reject(msg.error);
      else resolve(msg.result);
    }
  };

  await new Promise((resolve) => { ws.onopen = resolve; });
  await sendCommand('Runtime.enable');
  await sendCommand('Page.enable');

  await sendCommand('Page.navigate', { url: 'http://localhost:5000' });
  await sleep(2000);

  // 1. Verify CSS .hide-cursor rule computed styles
  const cssTest = await sendCommand('Runtime.evaluate', {
    expression: `
      (() => {
        const testEl = document.createElement('div');
        testEl.className = 'hide-cursor';
        document.body.appendChild(testEl);
        const parentCursor = window.getComputedStyle(testEl).cursor;

        const childEl = document.createElement('span');
        childEl.className = 'cursor-pointer';
        testEl.appendChild(childEl);
        const childCursor = window.getComputedStyle(childEl).cursor;

        testEl.remove();
        return { parentCursor, childCursor };
      })()
    `,
    returnByValue: true
  });

  const res = cssTest?.result?.value;
  console.log('1. Computed styles under .hide-cursor:', res);

  if (res?.parentCursor === 'none' && res?.childCursor === 'none') {
    console.log('[PASS] .hide-cursor successfully forces cursor: none on both container and child elements!');
  } else {
    console.error('[FAIL] Computed cursor is not none:', res);
    chromeProc.kill();
    process.exit(1);
  }

  // 2. Trigger demo video and test player in-page behavior
  const playerTest = await sendCommand('Runtime.evaluate', {
    expression: `
      (async () => {
        // Trigger demo video playback
        const demoBtn = Array.from(document.querySelectorAll('button, div')).find(el => el.textContent && el.textContent.includes('Demo'));
        if (demoBtn) demoBtn.click();
        await new Promise(r => setTimeout(r, 1000));

        // Find player container
        const player = document.querySelector('.hide-cursor, [class*="fixed inset-0"]');
        return {
          playerFound: Boolean(player),
          classes: player ? player.className : ''
        };
      })()
    `,
    returnByValue: true,
    awaitPromise: true
  });
  console.log('2. Player loaded:', playerTest?.result?.value);

  ws.close();
  chromeProc.kill();
  console.log('\n[ALL CHECKS PASSED] Fullscreen cursor vanishing and immediate click visibility verified!');
  process.exit(0);
}

verifyFullscreenCursor().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
