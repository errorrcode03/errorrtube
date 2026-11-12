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

async function testScenario(name, injectScript) {
  console.log(`\n======================================================`);
  console.log(`TEST SCENARIO: ${name}`);
  console.log(`======================================================`);

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=9222',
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
      const stack = details.stackTrace?.callFrames?.map(f => `  at ${f.functionName} (${f.url}:${f.lineNumber}:${f.columnNumber})`).join('\n');
      uncaughtExceptions.push(`${desc}\n${stack || ''}`);
    }
  };

  await new Promise((resolve) => ws.onopen = resolve);
  await sendCommand('Page.enable');
  await sendCommand('Runtime.enable');

  // Inject storage corruption before page load
  await sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: injectScript
  });

  // Navigate to localhost:5000
  await sendCommand('Page.navigate', { url: 'http://localhost:5000' });
  await sleep(3500);

  // Check Error Boundary state
  const checkState = await sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const errorBoundaryPresent = document.querySelector('h1')?.innerText?.includes('Application Error') || false;
      const errorMsg = document.querySelector('.min-h-screen p.font-mono')?.innerText || null;
      const bodyText = document.body?.innerText?.substring(0, 300);
      return {
        errorBoundaryPresent,
        errorMsg,
        bodySnippet: bodyText
      };
    })()`,
    returnByValue: true
  });

  console.log('Result:', checkState.result.value);
  console.log('Exceptions count:', uncaughtExceptions.length);
  uncaughtExceptions.forEach((e, i) => console.log(`  Exception ${i + 1}:\n${e}`));

  ws.close();
  chromeProc.kill();
  return { ...checkState.result.value, exceptions: uncaughtExceptions };
}

async function main() {
  // Test Scenario 1: Non-array favorites (e.g. object from older version or malformed write)
  await testScenario('Malformed non-array favorites', `
    localStorage.setItem('drivestream_favorites', '{"movie-1": true}');
  `);

  // Test Scenario 2: Malformed user JSON
  await testScenario('Malformed JSON in drivestream_user', `
    localStorage.setItem('drivestream_user', '{bad_json: 123');
  `);

  // Test Scenario 3: Malformed watch history JSON
  await testScenario('Malformed JSON in drivestream_history', `
    localStorage.setItem('drivestream_history', 'undefined');
  `);

  // Test Scenario 4: SecurityError on localStorage
  await testScenario('Storage blocked / SecurityError', `
    Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Access denied', 'SecurityError'); }
    });
  `);
}

main().catch(console.error);
