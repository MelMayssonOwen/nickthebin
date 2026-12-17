import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

// Runtime only. Nothing here persists, caches, or publishes article content.
const PUBLIC_TOKEN = process.env.AUTOSEO_PUBLIC_TOKEN;
const SIGNING_SECRET = process.env.AUTOSEO_SIGNING_SECRET;
const ORIGIN = 'https://nickthebin.com';
const INDEX = '/blog/answers';
const SITEMAP = '/sitemaps/answers.xml';
const WEBHOOK = '/api/autoseo-publish';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_FEED_BYTES = 8 * 1024 * 1024;
const PROBE_PREFIX = 'autoseo-connection-probe-';
const CAPABILITIES = {
  jsonLd: 'native', llmsTxt: false, robots: false,
  schedule: false, internalLinks: false, featuredMedia: false,
};

const validSlug = (slug) => typeof slug === 'string' && slug.length <= 200
  && slug === slug.trim() && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
const validTitle = (title) => typeof title === 'string'
  && title.trim().length > 0 && title.length <= 300;
const postURL = (slug) => `${ORIGIN}${INDEX}/${slug}`;
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const jsonLD = (value) => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,
  (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

function send(req, res, status, type, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function json(req, res, status, value, headers = {}) {
  send(req, res, status, 'application/json', JSON.stringify(value), {
    'Connection': 'close', 'X-Robots-Tag': 'noindex', ...headers,
  });
}

function page({ title, description = '', path = INDEX, content, noindex = false, schema }) {
  const canonical = `${ORIGIN}${path}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} | Nick the Bin</title>
<meta name="description" content="${escape(description)}">
<meta name="robots" content="${noindex ? 'noindex, follow' : 'index, follow, max-snippet:-1, max-image-preview:large'}">
<link rel="canonical" href="${escape(canonical)}">
<meta property="og:title" content="${escape(title)}"><meta property="og:description" content="${escape(description)}">
<meta property="og:url" content="${escape(canonical)}">
${noindex ? '' : '<script defer src="/stats/script.js" data-website-id="4c3de8a5-2de5-4785-9bb7-fc530beb05fa" data-host-url="/stats" data-domains="nickthebin.com"></script>'}
${schema ? `<script type="application/ld+json">${jsonLD(schema)}</script>` : ''}
<style>body{max-width:48rem;margin:0 auto;padding:2rem 1rem;background:#0b0b0f;color:#d7dde3;font:1rem/1.65 system-ui,sans-serif}a{color:#a7d6ff}nav,footer{margin:1rem 0}h1,h2{line-height:1.2}img,video{max-width:100%;height:auto}pre{overflow:auto}article{overflow-wrap:anywhere}li{margin:1rem 0}</style>
</head><body><nav aria-label="Main"><a href="/">Play Nick the Bin</a> · <a href="${INDEX}">Answers</a></nav>
<main>${content}</main><footer>Nick the Bin</footer></body></html>`;
}

function unavailable(req, res, path) {
  send(req, res, 503, 'text/html', page({
    title: 'Answers temporarily unavailable', path, noindex: true,
    content: '<h1>Answers temporarily unavailable</h1><p>Please try again shortly.</p>',
  }), { 'Retry-After': '60', 'X-Robots-Tag': 'noindex' });
}

function notFound(req, res, path) {
  send(req, res, 404, 'text/html', page({
    title: 'Answer not found', path, noindex: true,
    content: '<h1>Answer not found</h1><p><a href="/blog/answers">Browse answers</a></p>',
  }), { 'X-Robots-Tag': 'noindex' });
}

function freshTimestamp(timestamp) {
  return typeof timestamp === 'string' && /^[1-9][0-9]{0,11}$/.test(timestamp)
    && String(Number(timestamp)) === timestamp
    && Number.isSafeInteger(Number(timestamp))
    && Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) <= 300;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => fail(408), 5000);
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', data).off('end', end).off('aborted', aborted);
    };
    const fail = (status) => {
      cleanup();
      req.resume();
      reject(Object.assign(new Error('Body rejected'), { status }));
    };
    const data = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return fail(413);
      chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    const error = () => fail(400);
    const aborted = () => fail(400);
    req.on('data', data).once('end', end).once('error', error).once('aborted', aborted);
  });
}

async function acknowledge(req, res) {
  if (!SIGNING_SECRET) return json(req, res, 503, { ok: false, error: 'Receiver not configured' });
  const timestamp = req.headers['x-autoseo-timestamp'];
  const signature = req.headers['x-autoseo-signature'];
  if (!freshTimestamp(timestamp) || typeof signature !== 'string'
    || signature.length !== 64 || !/^[0-9a-f]{64}$/i.test(signature)) {
    return json(req, res, 401, { ok: false, error: 'Unauthorized' });
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    return json(req, res, 413, { ok: false, error: 'Body too large' });
  }
  let raw;
  try { raw = await readBody(req); }
  catch (error) { return json(req, res, error.status, { ok: false, error: 'Request body rejected' }); }
  const expected = createHmac('sha256', SIGNING_SECRET).update(`${timestamp}.`).update(raw).digest();
  if (!freshTimestamp(timestamp) || !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    return json(req, res, 401, { ok: false, error: 'Unauthorized' });
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
    || (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) {
    return json(req, res, 415, { ok: false, error: 'Expected uncompressed JSON' });
  }
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { return json(req, res, 400, { ok: false, error: 'Invalid JSON' }); }
  if (!payload || Array.isArray(payload) || !validSlug(payload.slug) || !validTitle(payload.title)
    || !['draft', 'publish', 'future'].includes(payload.status)
    || (payload.slug.startsWith(PROBE_PREFIX)
      && (payload.status !== 'draft' || !/^autoseo-connection-probe-[0-9a-f]{8}$/.test(payload.slug)))) {
    return json(req, res, 400, { ok: false, error: 'Invalid slug, title or status' });
  }
  // Acknowledge only, including the signed draft probe. Never use payload content for SSR.
  return json(req, res, 200, {
    ok: true, remoteId: payload.slug, slug: payload.slug,
    url: postURL(payload.slug), capabilities: CAPABILITIES,
  });
}

async function readFeed(slug, offset = 0) {
  if (!PUBLIC_TOKEN) throw new Error('Feed not configured');
  const base = `https://api.timetopost.co/api/autoseo/public/${encodeURIComponent(PUBLIC_TOKEN)}/posts`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    // Fixed origin and paths, no forwarded host, cookies, query parameters, or redirects.
    const response = await fetch(slug ? `${base}/${encodeURIComponent(slug)}` : `${base}?limit=50&offset=${offset}`, {
      headers: { Accept: 'application/json' }, redirect: 'error', signal: controller.signal,
    });
    if (slug && response.status === 404) { await response.body?.cancel(); return null; }
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      await response.body?.cancel();
      throw new Error('Feed unavailable');
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_FEED_BYTES) { controller.abort(); throw new Error('Feed too large'); }
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally { clearTimeout(timer); }
}

function visiblePost(post) {
  return post && validSlug(post.slug) && validTitle(post.title)
    && !post.slug.startsWith(PROBE_PREFIX)
    && (post.status === undefined || ['publish', 'published'].includes(post.status))
    && (!post.publishedAt || Date.parse(post.publishedAt) <= Date.now());
}

async function listPosts() {
  if (!PUBLIC_TOKEN) return [];
  const posts = new Map();
  for (let offset = 0; offset < 1000; offset += 50) {
    const data = await readFeed(undefined, offset);
    if (!Array.isArray(data?.posts)) throw new Error('Invalid feed');
    for (const post of data.posts.filter(visiblePost)) posts.set(post.slug, post);
    if (data.posts.length < 50) break;
  }
  return [...posts.values()].sort((a, b) => (publishedDate(b) || '').localeCompare(publishedDate(a) || ''));
}

function publishedDate(post) {
  return typeof post.publishedAt === 'string' && Number.isFinite(Date.parse(post.publishedAt))
    ? new Date(post.publishedAt).toISOString() : undefined;
}

async function publicPage(req, res, path, slug) {
  try {
    if (path === INDEX || path === SITEMAP) {
      const posts = await listPosts();
      if (path === SITEMAP) {
        const urls = posts.length ? [`${ORIGIN}${INDEX}`, ...posts.map((post) => postURL(post.slug))] : [];
        return send(req, res, 200, 'application/xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((url) => `<url><loc>${escape(url)}</loc></url>`).join('')}</urlset>`,
          posts.length ? {} : { 'X-Robots-Tag': 'noindex' });
      }
      const content = posts.length
        ? `<ul>${posts.map((post) => `<li><a href="${escape(`${INDEX}/${post.slug}`)}">${escape(post.title)}</a>${typeof post.excerpt === 'string' ? `<p>${escape(post.excerpt)}</p>` : ''}</li>`).join('')}</ul>`
        : '<p>No answers have been published yet.</p>';
      return send(req, res, 200, 'text/html', page({
        title: 'Answers', content: `<h1>Answers</h1>${content}`, noindex: !posts.length,
        schema: posts.length ? { '@context': 'https://schema.org', '@type': 'Blog', name: 'Nick the Bin Answers', url: `${ORIGIN}${INDEX}` } : undefined,
      }), posts.length ? {} : { 'X-Robots-Tag': 'noindex' });
    }
    if (slug.startsWith(PROBE_PREFIX)) return notFound(req, res, path);
    const data = await readFeed(slug);
    if (data === null || data?.post === null) return notFound(req, res, path);
    const post = data?.post;
    if (!post || post.slug !== slug || !validTitle(post.title) || typeof post.bodyHtml !== 'string' || !post.bodyHtml.trim()) {
      throw new Error('Invalid post');
    }
    if (!visiblePost(post)) return notFound(req, res, path);
    const date = publishedDate(post);
    const description = typeof post.excerpt === 'string' ? post.excerpt : '';
    const author = typeof post.author?.name === 'string' ? post.author.name : '';
    const disclosure = typeof post.aiDisclosure === 'string' ? post.aiDisclosure : '';
    // bodyHtml is trusted ONLY from TimeToPost's approved, provider-sanitized public feed.
    // All surrounding markup/metadata is escaped; provider canonicalUrl/jsonLd are not used.
    return send(req, res, 200, 'text/html', page({
      title: post.title, description, path,
      content: `<article><h1>${escape(post.title)}</h1>${date ? `<p><time datetime="${escape(date)}">${escape(date.slice(0, 10))}</time></p>` : ''}${author ? `<p>${escape(author)}</p>` : ''}${description ? `<p>${escape(description)}</p>` : ''}${disclosure ? `<aside>${escape(disclosure)}</aside>` : ''}${post.bodyHtml}</article>`,
      schema: {
        '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title,
        description, url: postURL(slug), mainEntityOfPage: postURL(slug), datePublished: date,
        author: author ? { '@type': post.author.type === 'Organization' ? 'Organization' : 'Person', name: author } : undefined,
        publisher: { '@type': 'Organization', name: 'Nick the Bin', url: ORIGIN },
      },
    }));
  } catch { return unavailable(req, res, path); }
}

const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, async (req, res) => {
  try {
    // Ignore tracking queries without decoding or normalizing the raw path.
    const path = req.url?.split("?", 1)[0];
    const slug = path?.startsWith(`${INDEX}/`) ? path.slice(INDEX.length + 1) : undefined;
    if (path !== WEBHOOK && path !== INDEX && path !== SITEMAP && !validSlug(slug)) {
      return json(req, res, 404, { ok: false, error: 'Not found' });
    }
    const allowed = path === WEBHOOK ? ['POST'] : ['GET', 'HEAD'];
    if (!allowed.includes(req.method)) {
      return json(req, res, 405, { ok: false, error: 'Method not allowed' }, { Allow: allowed.join(', ') });
    }
    if (path === WEBHOOK) return await acknowledge(req, res);
    return await publicPage(req, res, path, slug);
  } catch {
    if (!res.headersSent) json(req, res, 500, { ok: false, error: 'Internal error' });
    else res.destroy();
  }
});

server.listen(3100, '127.0.0.1');
