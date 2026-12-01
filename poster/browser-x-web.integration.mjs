// Run explicitly (or through container/test.sh); the unit suite needs no browser.
// The same workflow as browser.integration.mjs, against a page shaped like X's new web client (x-web).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('poster HTTP workflow against the x-web client', { timeout: 600_000 }, async (t) => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  process.env.DATA_DIR = cleanup.use(await mkdtempDisposable(path.join(os.tmpdir(), 'poster-x-web-'))).path;
  process.env.TMPDIR = process.env.DATA_DIR;
  process.env.X_USERNAME = 'fixture_account';
  process.env.X_AUTH_TOKEN = 'offline-test';
  process.env.X_PASSWORD = '';
  process.env.HEADLESS = 'true';
  process.env.POSTER_PACING = '0';
  process.env.POSTER_X_WAIT_MS = '5000';
  process.env.ELEVENLABS_API_KEY = 'offline-elevenlabs';
  const srt = '1\n00:00:00,000 --> 00:00:02,500\nNieuws uit West-Brabant.\n\n';
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://api.elevenlabs.io/v1/speech-to-text') {
      return new globalThis.Response(JSON.stringify({ additional_formats: [{
        requested_format: 'srt', is_base64_encoded: false, content: srt,
      }] }));
    }
    assert.equal(new URL(url).hostname, '127.0.0.1', 'no external HTTP in the offline test');
    return realFetch(url, options);
  });
  const logs = [];
  const realLog = console.log;
  t.mock.method(console, 'log', (...args) => {
    logs.push(args.join(' '));
    realLog(...args);
  });

  const poster = await import('./server.mjs');
  const server = poster.server;
  cleanup.defer(async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
  });
  const context = cleanup.use(await poster.launch());
  const fixture = (name) => readFile(new URL(`../testdata/contract/${name}`, import.meta.url), 'utf8');
  const pageHTML = await fixture('browser-page-x-web.html');
  // The fixtures' newest post moves to a minute ago; everything keeps its distance to it.
  const recentFixture = async (name) => {
    const body = await fixture(name);
    const shift = Date.now() - 60_000 - Date.parse('2026-10-02T13:30:00Z');
    return body.replaceAll(/"created_at_ms": (\d+)/g, (_, ms) => `"created_at_ms": ${Number(ms) + shift}`);
  };
  // x-web calls api.x.com and upload.x.com from x.com.
  const cors = { 'access-control-allow-origin': 'https://x.com', 'access-control-expose-headers': 'x-offline-next' };
  const published = [];
  const uploads = [];
  const unexpected = [];
  let profilePages;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href === 'https://abs.twimg.com/x-web/x-web/entry-client.js') return route.fulfill({ contentType: 'text/javascript', body: '' });
    if (url.origin === 'https://upload.x.com' && url.pathname === '/i/media/upload.json') {
      const command = url.searchParams.get('command');
      const category = url.searchParams.get('media_category');
      uploads.push([command, category].filter(Boolean).join(' '));
      if (command === 'APPEND') {
        if (url.searchParams.get('media_id') === 'caption-123') assert.equal(request.postData(), srt);
        return route.fulfill({ status: 204, headers: cors });
      }
      const id = command === 'INIT' && category === 'subtitles' ? 'caption-123' : url.searchParams.get('media_id') || 'media-123';
      const body = { media_id_string: id };
      if (command === 'STATUS') body.processing_info = { state: 'succeeded', progress_percent: 100 };
      if (command === 'FINALIZE' && category === null && id === 'media-123' && uploads.includes('INIT amplify_video')) body.processing_info = { state: 'pending', check_after_secs: 1 };
      return route.fulfill({ status: command === 'INIT' ? 202 : 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (url.href === 'https://api.x.com/1.1/media/subtitles/create.json') {
      uploads.push('subtitles/create');
      return route.fulfill({ status: 200, headers: cors, body: '' });
    }
    if (url.href === 'https://api.x.com/graphql/offline/CreateTweet') {
      const page = context.pages()[0];
      const { tweet_text: text, reply, card_uri: card } = request.postDataJSON().variables;
      assert.equal(card, reply ? 'tombstone://card' : undefined);
      published.push(text);
      if (text === 'Image') assert.equal(await page.locator('[data-media-tile] img').count(), 1);
      if (text === 'Video') {
        assert.equal(await page.locator('[data-media-tile] video').count(), 1);
        assert.deepEqual(uploads.slice(-4), ['INIT subtitles', 'APPEND', 'FINALIZE', 'subtitles/create'], 'captions upload after the Post click');
      }
      // x-web's response, with the reply target outside legacy.
      return route.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify({ data: { create_tweet: { tweet_results: { result: {
        __typename: 'Tweet',
        rest_id: reply ? '900000000000000602' : '900000000000000601',
        core: { user_results: { result: { rest_id: '100000000000000001', core: { screen_name: 'fixture_account' } } } },
        details: { full_text: text },
        ...(reply && { reply_to_results: { rest_id: reply.in_reply_to_tweet_id } }),
      } } } } }) });
    }
    const tab = { UserOriginalsTimeline: 'posts', UserRepliesTimeline: 'replies' }[url.pathname.split('/').pop()];
    if (url.origin === 'https://api.x.com' && tab) {
      const variables = JSON.parse(url.searchParams.get('variables'));
      assert.equal(variables.screenName, 'fixture_account');
      const firstPage = variables.cursor === null && profilePages?.[tab];
      return route.fulfill({
        headers: { ...cors, ...(firstPage && { 'x-offline-next': 'true' }) },
        contentType: 'application/json',
        body: firstPage || JSON.stringify({ data: { user_result_by_screen_name: { result: {
          [tab === 'posts' ? 'profile_user_originals_timeline' : 'profile_user_replies_timeline']: { timeline: { instructions: [
            { __typename: 'TimelineAddEntries', entries: [{ entry_id: 'cursor-bottom-0', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', value: 'end' } }] },
          ] } },
        } } } }),
      });
    }
    if (url.origin === 'https://x.com' && (['/home', '/fixture_account', '/fixture_account/with_replies'].includes(url.pathname) || /^\/fixture_account\/status\/\d+$/.test(url.pathname))) {
      return route.fulfill({ contentType: 'text/html', body: pageHTML });
    }
    unexpected.push(request.url());
    return route.abort();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/post`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  await t.test('reads headline posts and link replies from both profile tabs', async () => {
    profilePages = {
      posts: await recentFixture('x-web-user-originals-timeline.json'),
      replies: await recentFixture('x-web-user-replies-timeline.json'),
    };
    const response = await fetch(`${base}/recent?hours=1`);
    assert.equal(response.status, 200);
    const { posts, complete } = await response.json();
    assert.equal(complete, true);
    const status = (id) => `https://x.com/fixture_account/status/${id}`;
    assert.deepEqual(posts.map((post) => [post.id, post.urls, post.replyTo]).sort(), [
      ['900000000000002001', [], undefined],
      ['900000000000002002', ['https://example.invalid/articles/text'], undefined],
      ['900000000000002101', [], undefined],
      ['900000000000002102', ['https://example.invalid/articles/replied'], status('900000000000002101')],
    ]);
    assert.ok(logs.some((line) => line.endsWith('X serves its x-web web client')));
  });

  await t.test('publishes text and image posts', async () => {
    for (const body of [{ text: 'Text' }, { text: 'Image', image: { mime: 'image/png', data: 'aW1hZ2U=' } }]) {
      const response = await post(body);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).url, 'https://x.com/fixture_account/status/900000000000000601');
    }
    assert.deepEqual(published.slice(-2), ['Text', 'Image']);
  });

  await t.test('publishes a video with captions selected in the media editor', async () => {
    const response = await fetch(`${base}/post-video`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4', 'x-post-text': Buffer.from('Video').toString('base64') },
      body: Buffer.from('synthetic MP4'),
    });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.captions, 'attached');
    assert.equal(published.at(-1), 'Video');
  });

  await t.test('replies to an own post through its reply action', async () => {
    const response = await fetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '👉 Lees het hele verhaal: https://example.invalid/a', inReplyTo: 'https://x.com/fixture_account/status/900000000000000601' }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.url, 'https://x.com/fixture_account/status/900000000000000602');
    assert.equal(published.at(-1), '👉 Lees het hele verhaal: https://example.invalid/a');
  });

  await t.test('clears text that a failed post left in the composer', async () => {
    const page = context.pages()[0];
    await page.evaluate(() => globalThis.localStorage.setItem('offline-unsent', 'Kop van een post die niet geplaatst werd'));
    const response = await post({ text: 'Nieuwe kop' });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(published.at(-1), 'Nieuwe kop');
    assert.ok(logs.some((line) => line.endsWith('composer contains leftover text; clearing it')));

    await page.evaluate(() => globalThis.localStorage.setItem('offline-unsent', 'Oud antwoord'));
    const reply = await fetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Nieuw antwoord', inReplyTo: 'https://x.com/fixture_account/status/900000000000000601' }),
    });
    assert.equal(reply.status, 200, (await reply.clone().json()).error);
    assert.equal(published.at(-1), 'Nieuw antwoord');
  });

  await t.test('a dry run discards the composer without saving a draft', async () => {
    const before = [...published];
    const response = await post({ text: 'Dry run', dryRun: true });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.dryRun, true);
    assert.equal(await context.pages()[0].locator('[role=dialog]:visible').count(), 0);
    assert.deepEqual(published, before);
  });

  assert.deepEqual(unexpected, [], 'all browser requests must use the offline fixture');
});
