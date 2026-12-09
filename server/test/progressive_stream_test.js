'use strict';

/**
 * End-to-end FFmpeg checks for the converted stream arguments.
 *
 * Regression covered: `-bsf:v dump_extra` on a stream-copy path produced an
 * MP4 that Chrome/Android/TV browsers could download but not decode (zero frames,
 * invalid NAL sizes). The copy path must stay a plain copy. The transcode path
 * must honor the planned bitrate ceiling.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
const { __test } = require('../index');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-conv-test-'));
const samplePath = path.join(tmpDir, 'sample.mkv');

function run(command, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve({ code: null, stdout, stderr: `${stderr}\n(timeout)` });
    }, timeoutMs);
    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function startRangeServer(filePath) {
  const data = fs.readFileSync(filePath);
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { 'Content-Length': data.length, 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes' });
      return res.end(data);
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416).end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
    if (start > end || start >= data.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${data.length}` }).end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': end - start + 1,
      'Content-Type': 'video/x-matroska',
      'Accept-Ranges': 'bytes'
    });
    res.end(data.subarray(start, end + 1));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function argsForLocalInput(args, url, outputPath) {
  const next = [...args];
  const inputIndex = next.indexOf('-i');
  next[inputIndex + 1] = url;
  const pipeIndex = next.lastIndexOf('pipe:1');
  next[pipeIndex] = outputPath;
  return next;
}

async function countFrames(filePath) {
  const result = await run(ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-count_frames',
    '-show_entries', 'stream=nb_read_frames',
    '-of', 'default=nw=1:nk=1',
    filePath
  ], 30000);
  return {
    frames: Number.parseInt(String(result.stdout).trim(), 10) || 0,
    stderr: result.stderr
  };
}

async function main() {
  console.log('Generating a short high-bitrate H.264/Matroska sample...');
  const generated = await run(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '3000k',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    samplePath
  ]);
  assert.strictEqual(generated.code, 0, generated.stderr);
  const { server, port } = await startRangeServer(samplePath);
  const url = `http://127.0.0.1:${port}/sample.mkv`;

  try {
    const copyOutput = path.join(tmpDir, 'copy.mp4');
    const copyArgs = argsForLocalInput(__test.buildProgressiveArgs({
      fileId: 'sample',
      token: null,
      accountId: null,
      audioTrack: 0,
      ss: 0,
      boost: 1,
      audioDelay: 0,
      shouldTranscodeVideo: false,
      isHevc: false,
      encoder: null
    }), url, copyOutput);
    const copyRun = await run(ffmpegPath, copyArgs);
    assert.strictEqual(copyRun.code, 0, copyRun.stderr);
    assert.ok(!copyRun.stderr.includes('Invalid NAL unit size'), copyRun.stderr);
    const copyFrames = await countFrames(copyOutput);
    assert.ok(copyFrames.frames >= 90, `copy output decoded only ${copyFrames.frames} frames`);
    console.log(`[PASS] stream copy remains decodable (${copyFrames.frames} frames)`);

    const transcodeOutput = path.join(tmpDir, 'transcode.mp4');
    const transcodeArgs = argsForLocalInput(__test.buildProgressiveArgs({
      fileId: 'sample',
      token: null,
      accountId: null,
      audioTrack: 0,
      ss: 0,
      boost: 1,
      audioDelay: 0,
      shouldTranscodeVideo: true,
      isHevc: false,
      encoder: 'libx264',
      targetKbps: 800,
      width: 640,
      height: 360
    }), url, transcodeOutput);
    const transcodeRun = await run(ffmpegPath, transcodeArgs);
    assert.strictEqual(transcodeRun.code, 0, transcodeRun.stderr);
    const transcodeFrames = await countFrames(transcodeOutput);
    assert.ok(transcodeFrames.frames >= 90, `transcode output decoded only ${transcodeFrames.frames} frames`);

    const sizeBytes = fs.statSync(transcodeOutput).size;
    const avgKbps = Math.round((sizeBytes * 8) / 4 / 1000);
    // 4 seconds at an 800 kbps cap plus audio/container overhead.
    assert.ok(avgKbps <= 1400, `transcoded output averaged ${avgKbps} kbps, above the planned ceiling`);
    assert.ok(avgKbps >= 300, `transcoded output averaged only ${avgKbps} kbps`);
    console.log(`[PASS] transcoded output honors the planned bitrate (${avgKbps} kbps, ${transcodeFrames.frames} frames)`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\nAll converted-stream FFmpeg checks passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Converted-stream FFmpeg checks failed:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
