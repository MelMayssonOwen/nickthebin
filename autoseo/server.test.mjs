import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('Answers shares the site tracker only on published pages', async (t) => {
  const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const id = home.match(/data-website-id="([^"]+)"/)[1];
  const post = { title: 'Sample post', slug: 'sample-post', bodyHtml: '<p>Sample</p>' };
  const oldToken = process.env.AUTOSEO_PUBLIC_TOKEN;
  process.env.AUTOSEO_PUBLIC_TOKEN = 'fixture';
  t.after(() => {
    if (oldToken === undefined) delete process.env.AUTOSEO_PUBLIC_TOKEN;
    else process.env.AUTOSEO_PUBLIC_TOKEN = oldToken;
  });
  let handle;
  t.mock.method(Server.prototype, 'listen', function () {
    handle = this.listeners('request')[0];
    return this;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/missing')) return new Response(null, { status: 404 });
    if (url.endsWith('/offline')) return new Response(null, { status: 503 });
    return Response.json(url.includes('?') ? { posts: [post] } : { post });
  });
  await import('./server.mjs');
  for (const [url, status, tracked] of [
    ['/blog/answers', 200, true],
    ['/blog/answers/sample-post?utm_source=sample', 200, true],
    ['/blog/answers/missing', 404, false],
    ['/blog/answers/offline', 503, false],
    ['/sitemaps/answers.xml', 200, false],
  ]) {
    let code, body;
    await handle({ method: 'GET', url }, {
      writeHead(value) { code = value; },
      end(value) { body = value; },
    });
    assert.equal(code, status, url);
    assert.equal((body.match(/data-website-id=/g) || []).length, Number(tracked), url);
    if (tracked) {
      assert.ok(body.includes(`data-website-id="${id}"`));
      assert.ok(body.includes('src="/stats/script.js"'));
      assert.ok(body.includes('data-host-url="/stats"'));
      assert.ok(body.includes('data-domains="nickthebin.com"'));
      assert.ok(body.includes(`href="https://nickthebin.com${url.split('?')[0]}"`));
    }
  }
});
