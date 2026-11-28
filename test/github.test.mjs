// Release lookup: plain repos, and repos that ship several bundles (owner/repo#bundle).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let api;
before(async () => {
  api = http.createServer((req, res) => {
    const asset = (name) => ({ name, size: 10, url: `http://x/${name}` });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v1.0.0',
      assets: [asset('bundle-linux-x64.tar.gz'), asset('web-bundle-linux-x64.tar.gz'), asset('web-bundle-linux-x64.tar.gz.sha256'), asset('worker-bundle-linux-x64.tar.gz')],
    }));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.HOST_GITHUB_API = `http://127.0.0.1:${api.address().port}`;
});
after(() => api.close());

test('parseSource reads owner/repo with an optional #bundle', async () => {
  const { parseSource } = await import('../src/lib/github.mjs');
  assert.deepEqual(parseSource('owner/app'), { repo: 'owner/app', bundle: null });
  assert.deepEqual(parseSource('owner/app#app-worker'), { repo: 'owner/app', bundle: 'app-worker' });
  assert.deepEqual(parseSource('https://github.com/owner/app#web'), { repo: 'owner/app', bundle: 'web' });
  assert.throws(() => parseSource('owner/app#Bad Name'), /bundle name/);
  assert.throws(() => parseSource('not a repo'), /owner\/repo/);
});

test('latestRelease picks the named bundle and its checksum', async () => {
  const { latestRelease } = await import('../src/lib/github.mjs');
  const plain = await latestRelease('owner/app', 't');
  assert.equal(plain.asset.name, 'bundle-linux-x64.tar.gz');
  assert.equal(plain.checksum, null);
  const web = await latestRelease('owner/app', 't', 'web');
  assert.equal(web.asset.name, 'web-bundle-linux-x64.tar.gz');
  assert.equal(web.checksum.name, 'web-bundle-linux-x64.tar.gz.sha256');
  await assert.rejects(latestRelease('owner/app', 't', 'missing'), /no missing-bundle-linux-x64.tar.gz asset/);
});
