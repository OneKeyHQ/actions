const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  uploadWithRetry,
  validateUploadResponse,
  buildFormData,
  isRetryableError,
  getRetryDelayMs,
  ServerResponseError,
} = require('../src/index.js');

const OK_BODY = { code: 0, message: 'success', data: { bundleVersion: 42, downloadUrl: 'https://example.com/ios.zip' } };

function reply(res, { status, body, headers = {} }) {
  const isText = typeof body === 'string';
  res.writeHead(status, { 'content-type': isText ? 'text/plain' : 'application/json', ...headers });
  res.end(isText ? body : JSON.stringify(body));
}

// Serves scripted responses in order; the last one repeats. A response with
// `early: true` is sent without reading the request body, like a gateway that
// gives up on a stalled upload.
async function withServer(responses, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const next = responses[Math.min(requests.length, responses.length - 1)];
    const record = { headers: req.headers, bytes: 0 };
    requests.push(record);
    if (next.early) {
      req.pause();
      reply(res, { ...next, headers: { connection: 'close', ...next.headers } });
      return;
    }
    req.on('data', (chunk) => {
      record.bytes += chunk.length;
    });
    req.on('end', () => reply(res, next));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/upload`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function upload(url, { maxRetries = 5, size = 256 * 1024 } = {}) {
  return uploadWithRetry({
    url,
    fileBuffer: Buffer.alloc(size, 1),
    fileName: 'ios-bundle.zip',
    fields: { appVersion: '6.6.0', platform: 'ios' },
    fileHash: 'a'.repeat(64),
    secret: 'test-secret',
    maxRetries,
    label: 'test',
    baseDelayMs: 1,
  });
}

describe('uploadWithRetry', () => {
  it('retries gateway 408 and 502 until the upload succeeds', async () => {
    await withServer(
      [
        { status: 408, body: 'request timeout' },
        { status: 502, body: '' },
        { status: 200, body: OK_BODY },
      ],
      async (url, requests) => {
        assert.deepEqual(await upload(url), OK_BODY);
        assert.equal(requests.length, 3);
        for (const req of requests) {
          assert.ok(req.headers['x-bundle-timestamp']);
          assert.ok(req.headers['x-bundle-signature']);
          assert.ok(req.bytes > 256 * 1024, 'full multipart body should be sent');
        }
      }
    );
  });

  it('retries when the gateway answers 408 before reading the body', async () => {
    await withServer(
      [
        { status: 408, body: 'request timeout', early: true },
        { status: 200, body: OK_BODY },
      ],
      async (url, requests) => {
        assert.deepEqual(await upload(url, { size: 8 * 1024 * 1024 }), OK_BODY);
        assert.equal(requests.length, 2);
      }
    );
  });

  it('retries the server uncaught-error code 40000', async () => {
    await withServer(
      [
        { status: 200, body: { code: 40000, message: 'Something went wrong. Try again.', data: null } },
        { status: 200, body: OK_BODY },
      ],
      async (url, requests) => {
        assert.deepEqual(await upload(url), OK_BODY);
        assert.equal(requests.length, 2);
      }
    );
  });

  it('does not retry a non-retryable server code', async () => {
    await withServer([{ status: 200, body: { code: 409, message: 'conflict', data: null } }], async (url, requests) => {
      await assert.rejects(upload(url), /non-retryable error: Server returned error: .*"code":409/);
      assert.equal(requests.length, 1);
    });
  });

  it('does not retry other HTTP 4xx', async () => {
    await withServer([{ status: 400, body: 'bad request' }], async (url, requests) => {
      await assert.rejects(upload(url), /non-retryable error: HTTP 400, body=bad request/);
      assert.equal(requests.length, 1);
    });
  });

  it('logs HTML error pages on a single line', async () => {
    const page = '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body></body>\r\n</html>';
    await withServer([{ status: 502, body: page }], async (url) => {
      await assert.rejects(
        upload(url, { maxRetries: 1 }),
        /HTTP 502, body=<html> <head><title>502 Bad Gateway<\/title><\/head> <body><\/body> <\/html> \(after/
      );
    });
  });

  it('rejects an invalid max-retries instead of looping', async () => {
    await assert.rejects(upload('http://127.0.0.1:9/upload', { maxRetries: Number.NaN }), /Invalid max-retries: NaN/);
  });

  it('gives up after max-retries and reports the last failure with trace headers', async () => {
    await withServer(
      [{ status: 502, body: '', headers: { 'cf-ray': 'abc123-SJC', server: 'cloudflare' } }],
      async (url, requests) => {
        await assert.rejects(
          upload(url, { maxRetries: 3 }),
          /all 3 attempts failed, last error: HTTP 502, cf-ray=abc123-SJC, server=cloudflare \(after [\d.]+s\)$/
        );
        assert.equal(requests.length, 3);
      }
    );
  });
});

describe('isRetryableError', () => {
  const httpError = (status) => Object.assign(new Error(`status ${status}`), { response: { status } });

  it('retries network errors, 408 and 5xx', () => {
    assert.equal(isRetryableError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
    for (const status of [408, 500, 502, 503, 504, 520, 522]) {
      assert.equal(isRetryableError(httpError(status)), true, `HTTP ${status}`);
    }
  });

  it('does not retry other 4xx', () => {
    for (const status of [400, 401, 403, 404, 409, 413, 429]) {
      assert.equal(isRetryableError(httpError(status)), false, `HTTP ${status}`);
    }
  });

  it('retries only the uncaught-error body code', () => {
    assert.equal(isRetryableError(new ServerResponseError({ code: 40000 })), true);
    for (const body of [{ code: 401 }, { code: 409 }, { code: 429 }, { code: 500 }, '<html>', null]) {
      assert.equal(isRetryableError(new ServerResponseError(body)), false, JSON.stringify(body));
    }
  });
});

describe('getRetryDelayMs', () => {
  it('backs off exponentially with jitter and a 30s cap', () => {
    for (let i = 0; i < 50; i++) {
      const first = getRetryDelayMs(1);
      assert.ok(first >= 1000 && first <= 2000, `attempt 1: ${first}`);
      const fourth = getRetryDelayMs(4);
      assert.ok(fourth >= 8000 && fourth <= 16000, `attempt 4: ${fourth}`);
      const late = getRetryDelayMs(10);
      assert.ok(late >= 15000 && late <= 30000, `attempt 10: ${late}`);
    }
  });
});

describe('buildFormData', () => {
  it('appends bundleType and isDiff when provided and rejects invalid values', () => {
    const form = buildFormData(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'ios-diff-bundle.zip', {
      appVersion: '6.9.0',
      platform: 'ios',
      bundleType: 'diff',
      isDiff: true,
    });
    const raw = form.getBuffer().toString('utf8');
    assert.match(raw, /name="bundleType"\r\n\r\ndiff\r\n/);
    assert.match(raw, /name="isDiff"\r\n\r\ntrue\r\n/);

    assert.throws(
      () =>
        buildFormData(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'ios-bundle.zip', {
          appVersion: '6.9.0',
          platform: 'ios',
          bundleType: 'patch',
        }),
      /invalid bundleType/i
    );
  });
});

describe('validateUploadResponse', () => {
  const hash = 'c'.repeat(64);

  it('validates full bundle responses and rejects mismatched or diff-flagged payloads', () => {
    const ok = validateUploadResponse({
      responseBody: {
        code: 0,
        data: {
          bundleVersion: 12,
          platform: 'ios',
          downloadUrl: 'https://cdn.example.com/ios.zip?token=secret-sig',
          sha256: hash,
          fileSize: '128',
        },
      },
      meta: { platform: 'ios', bundleType: 'full', isDiff: false },
      computedHash: hash,
      fileSize: 128,
    });
    assert.deepEqual(ok, {
      platform: 'ios',
      bundleVersion: '12',
      downloadUrl: 'https://cdn.example.com/ios.zip?token=secret-sig',
      sha256: hash,
      fileSize: '128',
    });

    // Missing downloadUrl redacts any diffDownloadUrl and fails
    assert.throws(
      () =>
        validateUploadResponse({
          responseBody: {
            code: 0,
            data: { bundleVersion: 12, platform: 'ios', diffDownloadUrl: 'https://cdn.example.com/ios-diff.zip?sig=secret' },
          },
          meta: { platform: 'ios', bundleType: 'full', isDiff: false },
          computedHash: hash,
          fileSize: 128,
        }),
      (err) => /missing downloadUrl/i.test(err.message) && !err.message.includes('sig=secret')
    );

    // Digest mismatch rejected
    assert.throws(
      () =>
        validateUploadResponse({
          responseBody: {
            code: 0,
            data: { bundleVersion: 12, platform: 'ios', downloadUrl: 'https://cdn.example.com/ios.zip', sha256: 'd'.repeat(64) },
          },
          meta: { platform: 'ios', bundleType: 'full', isDiff: false },
          computedHash: hash,
          fileSize: 128,
        }),
      /sha256 mismatch/i
    );
  });

  it('validates diff bundle responses and rejects full-only or mismatched diff payloads', () => {
    const ok = validateUploadResponse({
      responseBody: {
        code: 0,
        data: {
          bundleVersion: 12,
          platform: 'android',
          isDiff: true,
          diffDownloadUrl: 'https://cdn.example.com/android-diff.zip?sig=secret',
          diffSha256: hash,
          diffFileSize: '64',
        },
      },
      meta: { platform: 'android', bundleType: 'diff', isDiff: true },
      computedHash: hash,
      fileSize: 64,
    });
    assert.equal(ok.bundleType, 'diff');
    assert.equal(ok.isDiff, true);
    assert.equal(ok.diffDownloadUrl, 'https://cdn.example.com/android-diff.zip?sig=secret');
    assert.equal(ok.diffSha256, hash);
    assert.equal(ok.diffFileSize, '64');

    // Full-only server response for a diff upload must fail closed
    assert.throws(
      () =>
        validateUploadResponse({
          responseBody: {
            code: 0,
            data: { bundleVersion: 12, platform: 'android', downloadUrl: 'https://cdn.example.com/android.zip?sig=secret' },
          },
          meta: { platform: 'android', bundleType: 'diff', isDiff: true },
          computedHash: hash,
          fileSize: 64,
        }),
      (err) => /missing isDiff=true/i.test(err.message) && !err.message.includes('sig=secret')
    );

    // Missing diffDownloadUrl rejected
    assert.throws(
      () =>
        validateUploadResponse({
          responseBody: {
            code: 0,
            data: { bundleVersion: 12, platform: 'android', isDiff: true, diffSha256: hash },
          },
          meta: { platform: 'android', bundleType: 'diff', isDiff: true },
          computedHash: hash,
          fileSize: 64,
        }),
      /missing diffDownloadUrl/i
    );

    // Mismatched diffSha256 rejected
    assert.throws(
      () =>
        validateUploadResponse({
          responseBody: {
            code: 0,
            data: {
              bundleVersion: 12,
              platform: 'android',
              isDiff: true,
              diffDownloadUrl: 'https://cdn.example.com/android-diff.zip',
              diffSha256: 'e'.repeat(64),
            },
          },
          meta: { platform: 'android', bundleType: 'diff', isDiff: true },
          computedHash: hash,
          fileSize: 64,
        }),
      /sha256 mismatch/i
    );
  });
});

describe('action end-to-end logging and diff/full handling', () => {
  function parseResultsOutput(outputFile) {
    const content = fs.readFileSync(outputFile, 'utf8');
    const lines = content.split(/\r?\n/);
    const headerIndex = lines.findIndex((line) => line.startsWith('results<<'));
    if (headerIndex !== -1) {
      const delimiter = lines[headerIndex].slice('results<<'.length);
      const endIndex = lines.indexOf(delimiter, headerIndex + 1);
      return JSON.parse(lines.slice(headerIndex + 1, endIndex).join('\n'));
    }
    const singleLine = lines.find((line) => line.startsWith('results='));
    assert.ok(singleLine, `results output not found in GITHUB_OUTPUT:\n${content}`);
    return JSON.parse(singleLine.slice('results='.length));
  }

  function extractWarnings(stdout) {
    return stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith('::warning::'))
      .map((line) => line.slice('::warning::'.length));
  }

  function writeBundleFixture(tmpDir, platform, isDiff, bytes, overrides = {}) {
    const buf = Buffer.from(bytes);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const fileName = `${platform}${isDiff ? '-diff' : ''}-bundle.zip`;
    const infoExt = platform === 'electron' ? '.json.info' : '.zip.info';
    const infoName = `${platform}${isDiff ? '-diff' : ''}-bundle${infoExt}`;
    fs.writeFileSync(path.join(tmpDir, fileName), buf);
    fs.writeFileSync(
      path.join(tmpDir, infoName),
      JSON.stringify({
        appVersion: '6.9.0',
        appType: platform,
        sha256: sha,
        fileName,
        ...overrides,
      })
    );
    return { fileName, sha, size: buf.length };
  }

  async function runActionWithMockServer(setupFiles, { failDiff = false, entry = 'src/index.js', omitField } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-e2e-'));
    const secret = 'test-hmac-secret';
    const received = [];
    const userAgents = [];

    const server = http.createServer(async (req, res) => {
      try {
        const form = await new Request(`http://127.0.0.1${req.url}`, {
          method: 'POST',
          headers: req.headers,
          body: req,
          duplex: 'half',
        }).formData();
        const file = form.get('file');
        const buf = Buffer.from(await file.arrayBuffer());
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const expectedSig = crypto
          .createHmac('sha256', secret)
          .update(`${req.headers['x-bundle-timestamp']}:${sha}`)
          .digest('hex');
        assert.equal(req.headers['x-bundle-signature'], expectedSig);

        const platform = form.get('platform');
        const bundleType = form.get('bundleType');
        const isDiff = form.get('isDiff');
        userAgents.push(req.headers['user-agent']);
        received.push({ fileName: file.name, platform, bundleType, isDiff });

        if (failDiff && bundleType === 'diff') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 400, message: 'diff upload rejected' }));
          return;
        }

        const data = bundleType === 'diff'
          ? {
              bundleVersion: 99,
              platform,
              isDiff: true,
              diffDownloadUrl: `https://signed.example.com/${platform}-diff.zip?X-Tos-Signature=SECRET_TOKEN_DIFF_${platform}`,
              diffSha256: sha,
              diffFileSize: buf.length,
            }
          : {
              bundleVersion: 99,
              platform,
              downloadUrl: `https://signed.example.com/${platform}.zip?X-Tos-Signature=SECRET_TOKEN_FULL_${platform}`,
              sha256: sha,
              fileSize: buf.length,
            };
        if (omitField) delete data[omitField];
        reply(res, { status: 200, body: { code: 0, data } });
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 400, message: err.message }));
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const fixtures = setupFiles(tmpDir);
      const outputFile = path.join(tmpDir, 'github-output.txt');
      fs.writeFileSync(outputFile, '');

      const proc = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', entry)], {
          env: {
            PATH: process.env.PATH,
            GITHUB_OUTPUT: outputFile,
            'INPUT_SERVER-URL': `http://127.0.0.1:${server.address().port}`,
            'INPUT_UPLOAD-SECRET': secret,
            'INPUT_BUNDLE-DIR': tmpDir,
            'INPUT_COMMIT-HASH': 'a'.repeat(40),
            'INPUT_MAX-RETRIES': '1',
          },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

      return {
        ...proc,
        received,
        userAgents,
        warnings: extractWarnings(proc.stdout),
        results: parseResultsOutput(outputFile),
        fixtures,
      };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('ships the installed Axios version and uploads both bundle types via the action entry point', async () => {
    const run = await runActionWithMockServer((tmpDir) => ({
      full: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x01]),
      diff: writeBundleFixture(tmpDir, 'ios', true, [0x50, 0x4b, 0x03, 0x04, 0x02]),
    }), { entry: 'dist/index.js' });

    assert.equal(run.status, 0, `dist action failed:\n${run.stdout}\n${run.stderr}`);
    const agent = `axios/${require('axios/package.json').version}`;
    assert.deepEqual(run.userAgents, [agent, agent]);
    assert.deepEqual(run.warnings, []);
    assert.deepEqual(run.received.map((r) => r.bundleType), ['full', 'diff']);
    assert.equal(run.results.length, 2);
    assert.equal(run.results[0].sha256, run.fixtures.full.sha);
    assert.equal(run.results[1].diffSha256, run.fixtures.diff.sha);
    assert.equal(run.stdout.includes('SECRET_TOKEN_'), false);
  });

  for (const [bundleType, fields] of [
    ['full', ['platform', 'sha256', 'fileSize']],
    ['diff', ['platform', 'diffSha256', 'diffFileSize']],
  ]) {
    for (const omitField of fields) {
      it(`dist rejects a ${bundleType} receipt missing ${omitField} without publishing a result`, async () => {
        const run = await runActionWithMockServer(
          (dir) => writeBundleFixture(dir, 'ios', bundleType === 'diff', [0x50, 0x4b, 0x03, 0x04, 0x01]),
          { entry: 'dist/index.js', omitField }
        );
        assert.equal(run.status, 1);
        assert.deepEqual(run.results, []);
        assert.match(run.stdout, new RegExp(omitField, 'i'));
        assert.equal(run.stdout.includes('SECRET_TOKEN_'), false);
      });
    }
  }

  it('full-only: emits one warning per built platform without diff, skips unbuilt platforms, preserves legacy full output, and exits 0', async () => {
    const run = await runActionWithMockServer((tmpDir) => ({
      androidFull: writeBundleFixture(tmpDir, 'android', false, [0x50, 0x4b, 0x03, 0x04, 0x01]),
      iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x02]),
    }));

    assert.equal(run.status, 0, `action failed:\n${run.stdout}\n${run.stderr}`);
    assert.deepEqual(run.warnings, [
      '[android] Diff bundle (android-diff-bundle.zip) not found; uploading full bundle only.',
      '[ios] Diff bundle (ios-diff-bundle.zip) not found; uploading full bundle only.',
    ]);
    assert.equal(run.warnings.some((w) => w.includes('electron')), false);
    assert.deepEqual(run.received, [
      { fileName: 'android-bundle.zip', platform: 'android', bundleType: 'full', isDiff: 'false' },
      { fileName: 'ios-bundle.zip', platform: 'ios', bundleType: 'full', isDiff: 'false' },
    ]);
    assert.deepEqual(run.results, [
      {
        platform: 'android',
        bundleVersion: '99',
        downloadUrl: 'https://signed.example.com/android.zip?X-Tos-Signature=SECRET_TOKEN_FULL_android',
        sha256: run.fixtures.androidFull.sha,
        fileSize: String(run.fixtures.androidFull.size),
      },
      {
        platform: 'ios',
        bundleVersion: '99',
        downloadUrl: 'https://signed.example.com/ios.zip?X-Tos-Signature=SECRET_TOKEN_FULL_ios',
        sha256: run.fixtures.iosFull.sha,
        fileSize: String(run.fixtures.iosFull.size),
      },
    ]);
    assert.equal(run.stdout.includes('SECRET_TOKEN_FULL'), false);
    assert.equal(run.stdout.includes('Download URL:'), false);
  });

  it('mixed platforms: warns only for built platforms missing diff, never for platforms with diff or unbuilt platforms, and exits 0', async () => {
    const run = await runActionWithMockServer((tmpDir) => ({
      androidFull: writeBundleFixture(tmpDir, 'android', false, [0x50, 0x4b, 0x03, 0x04, 0x10]),
      iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x11]),
      iosDiff: writeBundleFixture(tmpDir, 'ios', true, [0x50, 0x4b, 0x03, 0x04, 0x12]),
    }));

    assert.equal(run.status, 0, `action failed:\n${run.stdout}\n${run.stderr}`);
    assert.deepEqual(run.warnings, [
      '[android] Diff bundle (android-diff-bundle.zip) not found; uploading full bundle only.',
    ]);
    assert.equal(run.warnings.some((w) => w.includes('ios')), false);
    assert.equal(run.warnings.some((w) => w.includes('electron')), false);
    assert.deepEqual(run.received, [
      { fileName: 'android-bundle.zip', platform: 'android', bundleType: 'full', isDiff: 'false' },
      { fileName: 'ios-bundle.zip', platform: 'ios', bundleType: 'full', isDiff: 'false' },
      { fileName: 'ios-diff-bundle.zip', platform: 'ios', bundleType: 'diff', isDiff: 'true' },
    ]);
    assert.deepEqual(run.results, [
      {
        platform: 'android',
        bundleVersion: '99',
        downloadUrl: 'https://signed.example.com/android.zip?X-Tos-Signature=SECRET_TOKEN_FULL_android',
        sha256: run.fixtures.androidFull.sha,
        fileSize: String(run.fixtures.androidFull.size),
      },
      {
        platform: 'ios',
        bundleVersion: '99',
        downloadUrl: 'https://signed.example.com/ios.zip?X-Tos-Signature=SECRET_TOKEN_FULL_ios',
        sha256: run.fixtures.iosFull.sha,
        fileSize: String(run.fixtures.iosFull.size),
      },
      {
        platform: 'ios',
        bundleType: 'diff',
        isDiff: true,
        bundleVersion: '99',
        diffDownloadUrl: 'https://signed.example.com/ios-diff.zip?X-Tos-Signature=SECRET_TOKEN_DIFF_ios',
        diffSha256: run.fixtures.iosDiff.sha,
        diffFileSize: String(run.fixtures.iosDiff.size),
      },
    ]);
    assert.equal(run.stdout.includes('SECRET_TOKEN_FULL'), false);
    assert.equal(run.stdout.includes('SECRET_TOKEN_DIFF'), false);
  });

  it('all platforms have diff: emits zero warnings, uploads all 6 bundles with distinct metadata, and hides signed URLs in logs', async () => {
    const run = await runActionWithMockServer((tmpDir) => ({
      androidFull: writeBundleFixture(tmpDir, 'android', false, [0x50, 0x4b, 0x03, 0x04, 0x21]),
      androidDiff: writeBundleFixture(tmpDir, 'android', true, [0x50, 0x4b, 0x03, 0x04, 0x22]),
      electronFull: writeBundleFixture(tmpDir, 'electron', false, [0x50, 0x4b, 0x03, 0x04, 0x23]),
      electronDiff: writeBundleFixture(tmpDir, 'electron', true, [0x50, 0x4b, 0x03, 0x04, 0x24]),
      iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x25]),
      iosDiff: writeBundleFixture(tmpDir, 'ios', true, [0x50, 0x4b, 0x03, 0x04, 0x26]),
    }));

    assert.equal(run.status, 0, `action failed:\n${run.stdout}\n${run.stderr}`);
    assert.deepEqual(run.warnings, []);
    assert.equal(run.received.length, 6);
    assert.deepEqual(run.received, [
      { fileName: 'android-bundle.zip', platform: 'android', bundleType: 'full', isDiff: 'false' },
      { fileName: 'android-diff-bundle.zip', platform: 'android', bundleType: 'diff', isDiff: 'true' },
      { fileName: 'electron-bundle.zip', platform: 'electron', bundleType: 'full', isDiff: 'false' },
      { fileName: 'electron-diff-bundle.zip', platform: 'electron', bundleType: 'diff', isDiff: 'true' },
      { fileName: 'ios-bundle.zip', platform: 'ios', bundleType: 'full', isDiff: 'false' },
      { fileName: 'ios-diff-bundle.zip', platform: 'ios', bundleType: 'diff', isDiff: 'true' },
    ]);
    assert.equal(run.results.length, 6);
    assert.deepEqual(
      run.results.filter((entry) => !entry.isDiff).map((entry) => Object.keys(entry).sort()),
      [
        ['bundleVersion', 'downloadUrl', 'fileSize', 'platform', 'sha256'],
        ['bundleVersion', 'downloadUrl', 'fileSize', 'platform', 'sha256'],
        ['bundleVersion', 'downloadUrl', 'fileSize', 'platform', 'sha256'],
      ]
    );
    assert.deepEqual(
      run.results.filter((entry) => entry.isDiff).map((entry) => entry.platform),
      ['android', 'electron', 'ios']
    );
    assert.equal(run.stdout.includes('SECRET_TOKEN_FULL'), false);
    assert.equal(run.stdout.includes('SECRET_TOKEN_DIFF'), false);
    assert.equal(run.stdout.includes('Download URL:'), false);
  });

  it('does not swallow real diff errors when a diff bundle is corrupted, mismatched, or fails upload', async () => {
    const corruptRun = await runActionWithMockServer((tmpDir) => ({
      iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x31]),
      iosDiff: writeBundleFixture(tmpDir, 'ios', true, Buffer.from('not-a-zip')),
    }));
    assert.notEqual(corruptRun.status, 0);
    assert.deepEqual(corruptRun.warnings, []);
    assert.equal(corruptRun.results.length, 1);
    assert.equal(corruptRun.results[0].platform, 'ios');
    assert.match(corruptRun.stdout, /::error::\[ios:diff\].*not a valid ZIP/);

    const digestMismatchRun = await runActionWithMockServer((tmpDir) => ({
      iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x32]),
      iosDiff: writeBundleFixture(tmpDir, 'ios', true, [0x50, 0x4b, 0x03, 0x04, 0x33], {
        sha256: 'f'.repeat(64),
      }),
    }));
    assert.notEqual(digestMismatchRun.status, 0);
    assert.deepEqual(digestMismatchRun.warnings, []);
    assert.match(digestMismatchRun.stdout, /::error::\[ios:diff\].*SHA256 mismatch/);

    const uploadFailRun = await runActionWithMockServer(
      (tmpDir) => ({
        iosFull: writeBundleFixture(tmpDir, 'ios', false, [0x50, 0x4b, 0x03, 0x04, 0x34]),
        iosDiff: writeBundleFixture(tmpDir, 'ios', true, [0x50, 0x4b, 0x03, 0x04, 0x35]),
      }),
      { failDiff: true }
    );
    assert.notEqual(uploadFailRun.status, 0);
    assert.deepEqual(uploadFailRun.warnings, []);
    assert.equal(uploadFailRun.results.length, 1);
    assert.match(uploadFailRun.stdout, /::error::\[ios:diff\].*Upload failed/);
  });
});
