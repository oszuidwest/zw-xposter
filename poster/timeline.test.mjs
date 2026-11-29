import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  createTimelineCollector,
  isFirstUserTweetsPage,
  parseCreateTweetResponse,
  parseUserTweetsPayload,
  postErrorResponse,
  profileTab,
} from './timeline.mjs';
import { account, timeline, pinnedPage, modulePage, nestedPage, notePage, replyPage, unreadablePage } from './timeline-fixtures.mjs';

const cutoff = Date.parse('2026-10-02T12:00:00.000Z');

async function fixture(name) {
  const file = new URL(`../testdata/contract/${name}`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

async function collectFirstPage(body) {
  const timeline = createTimelineCollector({ ...account, cutoff });
  timeline.add(await body, { firstPage: true });
  return timeline;
}

test('collects an ordinary timeline over multiple pages until the cutoff', async () => {
  const timeline = await collectFirstPage(fixture('user-tweets-page-1.json'));
  assert.equal(timeline.complete(), false);

  timeline.add(await fixture('user-tweets-page-2.json'));
  assert.deepEqual(timeline.result(), await fixture('recent-complete.json'));
  timeline.add(replyPage());
  assert.deepEqual(timeline.result().posts.find((post) => post.id === '900000000000000902')?.urls, ['https://example.invalid/articles/reply']);
});

for (const [name, page, complete, ids, urls] of [
  ['a post exactly at the cutoff leaves the timeline incomplete',
    () => withFirstPost(nestedPage(), (post) => { post.legacy.created_at = 'Fri Oct 02 12:00:00 +0000 2026'; }), false, ['900000000000000301']],
  ['an old pinned entry does not complete the requested range',
    pinnedPage, false, ['900000000000000202']],
  ['a recent pinned post is collected for the duplicate check',
    () => pinnedPage(true), true, ['900000000000000801'], ['https://example.invalid/articles/pinned']],
  ['an old quoted post is not treated as a top-level timeline entry',
    nestedPage, false, ['900000000000000301']],
  ['a tweet nested in a retweet is ignored', () => nestedPage(true), false, []],
  ['an empty page with a replaced Bottom cursor reaches the end',
    () => fixture('user-tweets-end.json'), true, []],
  ['an empty Replies tab as captured from X reaches the end',
    () => fixture('user-replies-empty.json'), true, []],
  ['a Bottom terminate instruction reaches the end',
    () => timeline({ type: 'TimelineTerminateTimeline', direction: 'Bottom' }), true, []],
  ['a page without a cursor or terminate instruction is incomplete',
    () => fixture('user-tweets-no-cursor.json'), false],
  ['a conversation module with a recent post does not establish the cutoff boundary',
    modulePage, false, ['900000000000000701']],
  ['a conversation module whose newest post is old establishes the cutoff boundary',
    () => modulePage(true), true, []],
]) {
  test(name, async () => {
    const result = (await collectFirstPage(page())).result();
    assert.equal(result.complete, complete);
    if (ids) assert.deepEqual(result.posts.map((post) => post.id), ids);
    if (urls) assert.deepEqual(result.posts[0].urls, urls);
    if (ids?.length === 0) assert.deepEqual(result, { posts: [], complete });
  });
}

function firstEntryResult(body) {
  const [instruction] = body.data.user.result.timeline_v2.timeline.instructions;
  const content = instruction.entry?.content || instruction.entries[0].content;
  return content.itemContent.tweet_results.result;
}

// The post at index in the first entry, a conversation module.
function moduleResult(body, index) {
  const [instruction] = body.data.user.result.timeline_v2.timeline.instructions;
  return instruction.entries[0].content.items[index].item.itemContent.tweet_results.result;
}

function removeAuthor(post) {
  delete post.core;
  delete post.legacy.user_id_str;
}

async function withFirstPost(source, change) {
  const body = await source;
  change(firstEntryResult(body));
  return body;
}

function assertUnreadable(body, pattern = /unreadable own post/, ownId = account.ownId) {
  const timeline = createTimelineCollector({ ...account, ownId, cutoff });
  assert.throws(() => timeline.add(body, { firstPage: true }), pattern);
  assert.equal(timeline.result().complete, false);
}

test('an own post without full_text makes the result incomplete', () => {
  assertUnreadable(unreadablePage((post) => { delete post.legacy.full_text; }));
});

test('an unknown entry type with any payload makes the result incomplete', () => {
  for (const body of [modulePage(), nestedPage()]) {
    const instruction = body.data.user.result.timeline_v2.timeline.instructions[0];
    const content = instruction.entries[0].content;
    for (const key of ['itemContent', 'items', 'postContent', 'value']) {
      instruction.entries[0].content = { entryType: 'TimelineTimelineItemV2', [key]: content.itemContent || content.items };
      assertUnreadable(body, /UserTweets has an unknown entry type: TimelineTimelineItemV2/);
    }
  }
});

test('an unknown instruction type with any payload makes the result incomplete', () => {
  for (const key of ['entries', 'entry', 'moduleItems', 'newEntries']) {
    const body = modulePage();
    const instructions = body.data.user.result.timeline_v2.timeline.instructions;
    instructions[0] = { type: 'TimelineAddEntriesV2', [key]: instructions[0].entries };
    assertUnreadable(body, /UserTweets has an unknown instruction type: TimelineAddEntriesV2/);
  }
});

test('known post-less instructions and entries without content are still skipped', () => {
  assert.deepEqual(parseUserTweetsPayload(timeline(
    { type: 'TimelineShowAlert' },
    { type: 'TimelineClearCache' },
    { type: 'TimelineClearEntriesUnreadState' },
    { type: 'TimelineMarkEntriesUnreadGreaterThanSortIndex' },
    { type: 'TimelineShowCover' },
    { type: 'TimelineTerminateTimeline', direction: 'Top' },
    { type: 'TimelineAddEntries', entries: [{}, { content: { entryType: 'TimelineTimelineCursor', cursorType: 'Top' } }] },
  ), account), { posts: [], oldestEntry: Infinity, reachedEnd: false });
});

test('adding posts to a module makes the result incomplete', () => {
  for (const instruction of [{ type: 'TimelineAddToModule' }, { type: 'TimelineAddToModule', moduleItems: [] }]) {
    assertUnreadable(timeline(instruction), /UserTweets has an unknown instruction type: TimelineAddToModule/);
  }
});

test('a tweet item without tweet_results makes the result incomplete', () => {
  const body = nestedPage();
  const itemContent = body.data.user.result.timeline_v2.timeline.instructions[0].entries[0].content.itemContent;
  itemContent.itemType = 'TimelineTweet';
  itemContent.renamed_results = itemContent.tweet_results;
  delete itemContent.tweet_results;
  assertUnreadable(body, /tweet item without tweet_results/);
});

test('an unknown wrapper with a falsy tweet makes the result incomplete', () => {
  for (const tweet of [null, false, 0, '']) {
    const body = nestedPage();
    body.data.user.result.timeline_v2.timeline.instructions[0].entries[0].content.itemContent.tweet_results.result = {
      __typename: 'TweetWithEditControl', tweet,
    };
    assertUnreadable(body, /unknown post wrapper: TweetWithEditControl/);
  }
});

test('non-array entries make the result incomplete', () => {
  for (const entries of [undefined, null, {}, 'entries']) {
    assertUnreadable(timeline(
      { type: 'TimelineAddEntries', entries },
      { type: 'TimelineTerminateTimeline', direction: 'Bottom' },
    ), /malformed entries/);
  }
});

test('a pinned entry without item content makes the result incomplete', () => {
  for (const entry of [undefined, {}, { content: {} }, { content: { itemContent: 'broken' } }, { content: { itemContent: true } }, { content: { itemContent: [] } }]) {
    const body = pinnedPage(true);
    body.data.user.result.timeline_v2.timeline.instructions[0].entry = entry;
    assertUnreadable(body, /pinned post without item content/);
  }
});

test('a visibility wrapper without a tweet object makes the result incomplete', () => {
  for (const tweet of [undefined, null, true, 'tweet', []]) {
    assertUnreadable(unreadablePage((post) => {
      for (const key of Object.keys(post)) delete post[key];
      Object.assign(post, { __typename: 'TweetWithVisibilityResults', tweet });
    }), /visibility wrapper without a tweet/);
  }
});

test('an own post in an unknown wrapper makes the result incomplete', () => {
  assertUnreadable(unreadablePage((post) => {
    const inner = { ...post };
    for (const key of Object.keys(post)) delete post[key];
    Object.assign(post, { __typename: 'TweetWithEditControl', tweet: inner });
  }), /unknown post wrapper: TweetWithEditControl/);
});

test('a wrapper nested in a visibility wrapper makes the result incomplete', () => {
  for (const nested of [{ __typename: 'TweetWithEditControl' }, { __typename: 'TweetWithVisibilityResults' }]) {
    assertUnreadable(unreadablePage((post) => {
      const inner = { ...post };
      for (const key of Object.keys(post)) delete post[key];
      Object.assign(post, { __typename: 'TweetWithVisibilityResults', tweet: { ...nested, tweet: inner } });
    }), /unknown post wrapper/);
  }
});

test('a malformed own user ID cannot start a timeline collection', () => {
  assert.throws(() => createTimelineCollector({ ...account, ownId: 'abc', cutoff }), /malformed own user id/);
});

for (const id of ['x', Number('1900000000000000002'), {}, ' 1', ['1']]) {
  test(`an own post with rest_id ${JSON.stringify(id)} makes the result incomplete`, () => {
    assertUnreadable(unreadablePage((post) => { post.rest_id = id; }));
  });

  test(`a CreateTweet response with rest_id ${JSON.stringify(id)} is malformed`, async () => {
    const body = await fixture('create-tweet-with-id.json');
    body.data.create_tweet.tweet_results.result.rest_id = id;
    assert.throws(() => parseCreateTweetResponse(body, account.username), /X returned a malformed post id/);
  });
}

test('a non-array errors field makes the result incomplete', () => {
  const body = timeline({ type: 'TimelineTerminateTimeline', direction: 'Bottom' });
  body.errors = { message: 'Timeout' };
  assertUnreadable(body, /UserTweets returned malformed errors/);
});

for (const [field, values] of [
  ['retweeted_status_result', [true, 'x', 1, []]],
  ['created_at', ['not a date', undefined, null, 0, '', '0']],
]) {
  for (const value of values) {
    test(`an own post with ${field} ${JSON.stringify(value)} makes the result incomplete`, () => {
      assertUnreadable(unreadablePage((post) => { post.legacy[field] = value; }));
    });
  }
}

test('an unreadable own pinned post makes the result incomplete', () => {
  const body = pinnedPage(true);
  firstEntryResult(body).legacy.created_at = null;
  assertUnreadable(body);
});

test('unreadable posts by others do not make the result incomplete', async () => {
  const timeline = await collectFirstPage(unreadablePage((post) => {
    delete post.legacy.full_text;
    delete post.legacy.entities;
  }, true));

  assert.deepEqual(timeline.result(), { posts: [], complete: true });
});

test('a post without a readable author cannot be passed by an older page', async () => {
  const timeline = createTimelineCollector({ ...account, cutoff });
  const body = await withFirstPost(fixture('user-tweets-page-1.json'), removeAuthor);
  assert.throws(() => timeline.add(body, { firstPage: true }), /without a readable author/);
  timeline.add(await fixture('user-tweets-page-2.json'));

  assert.equal(timeline.result().complete, false);
});

test('an end marker cannot complete a page with an unreadable author', async () => {
  const body = await withFirstPost(fixture('user-tweets-page-1.json'), removeAuthor);
  body.data.user.result.timeline_v2.timeline.instructions.push({
    type: 'TimelineTerminateTimeline', direction: 'Bottom',
  });
  assertUnreadable(body, /without a readable author/);
});

test('an own post with a handle but no legacy data fails closed', async () => {
  assertUnreadable(await withFirstPost(fixture('user-tweets-page-1.json'), (post) => {
    delete post.legacy;
  }));
});

test('tombstones and non-tweet items are still skipped', async () => {
  for (const result of [undefined, { __typename: 'TweetTombstone' }]) {
    const body = await fixture('user-tweets-page-1.json');
    body.data.user.result.timeline_v2.timeline.instructions[0].entries[0]
      .content.itemContent.tweet_results.result = result;
    const { posts } = parseUserTweetsPayload(body, account);
    assert.deepEqual(posts.map((post) => post.id), ['900000000000000102']);
  }
});

for (const [name, ownId, change] of [
  ['neither a user ID nor a handle', account.ownId, removeAuthor],
  ['an empty user result and no user ID', account.ownId, (post) => {
    post.core.user_results.result = {};
    delete post.legacy.user_id_str;
  }],
  ['only a user ID while the own ID is unknown', '', (post) => {
    delete post.core;
  }],
  ['only a post ID', account.ownId, (post) => {
    delete post.core;
    delete post.legacy;
  }],
  ['a numeric rather than string user ID and no handle', account.ownId, (post) => {
    delete post.core;
    post.legacy.user_id_str = Number(account.ownId);
  }],
  ['a non-decimal user ID beside its own handle', account.ownId, (post) => {
    post.legacy.user_id_str = '1x1';
  }],
  ['a non-string handle beside its own user ID', account.ownId, (post) => {
    post.core.user_results.result.core.screen_name = 5;
  }],
  ['a falsy non-string handle beside a valid legacy handle', account.ownId, (post) => {
    post.core.user_results.result.core.screen_name = 0;
    post.core.user_results.result.legacy = { screen_name: 'fixture_account' };
  }],
  ['a handle with a path beside its own user ID', account.ownId, (post) => {
    post.core.user_results.result.core.screen_name = 'fixture_account/status/1';
  }],
  ['a sixteen-character handle beside its own user ID', account.ownId, (post) => {
    post.core.user_results.result.core.screen_name = 'fixture_account1';
  }],
  ['an empty user ID beside its own handle', account.ownId, (post) => {
    post.legacy.user_id_str = '';
  }],
  ['a non-decimal user ID beside another handle', account.ownId, (post) => {
    post.legacy.user_id_str = '1x1';
    post.core.user_results.result.core.screen_name = 'other_account';
  }],
]) {
  test(`a post with ${name} makes the result incomplete`, async () => {
    assertUnreadable(await withFirstPost(fixture('user-tweets-page-1.json'), change), /without a readable author/, ownId);
  });
}

test('pinned and module posts without a readable author make the result incomplete', async () => {
  assertUnreadable(await withFirstPost(pinnedPage(true), removeAuthor), /without a readable author/);

  const module = modulePage();
  removeAuthor(moduleResult(module, 0));
  assertUnreadable(module, /without a readable author/);
});

for (const [name, ownId, change, ids] of [
  ['recognizes an own post by the user ID without a handle', account.ownId, (post) => {
    delete post.core;
  }, ['900000000000000101', '900000000000000102']],
  ['recognizes an own post by the handle without a user ID', account.ownId, (post) => {
    delete post.legacy.user_id_str;
  }, ['900000000000000101', '900000000000000102']],
  ['recognizes an own post by the handle beside a null user ID', account.ownId, (post) => {
    post.legacy.user_id_str = null;
  }, ['900000000000000101', '900000000000000102']],
  ['recognizes an own post by the legacy handle without a user ID', account.ownId, (post) => {
    delete post.legacy.user_id_str;
    post.core.user_results.result = { legacy: { screen_name: 'Fixture_Account' } };
  }, ['900000000000000101', '900000000000000102']],
  ['recognizes an own post by the handle while the own ID is unknown', '', () => {},
    ['900000000000000101', '900000000000000102']],
  ['skips a post known to be by another author through another user ID', account.ownId, (post) => {
    delete post.core;
    post.legacy.user_id_str = '100000000000000002';
  }, ['900000000000000102']],
  ['skips a post known to be by another author through another handle', account.ownId, (post) => {
    delete post.legacy.user_id_str;
    post.core.user_results.result.core.screen_name = 'other_account';
  }, ['900000000000000102']],
]) {
  test(name, async () => {
    const body = await withFirstPost(fixture('user-tweets-page-1.json'), change);
    const { posts } = parseUserTweetsPayload(body, { ...account, ownId });

    assert.deepEqual(posts.map((post) => post.id), ids);
  });
}

for (const [name, change] of [
  ['no entities', (post) => {
    delete post.legacy.entities;
  }],
  ['null entities', (post) => {
    post.legacy.entities = null;
  }],
  ['entities without a urls list', (post) => {
    post.legacy.entities = { media: [] };
  }],
  ['an empty urls list beside an article t.co link', (post) => {
    post.legacy.entities.urls = [];
  }],
  ['urls that are not a list', (post) => {
    post.legacy.entities.urls = { expanded_url: 'https://example.invalid/articles/newest' };
  }],
  ['a link without expanded_url', (post) => {
    post.legacy.entities.urls = [{ url: 'https://t.co/newest' }];
  }],
  ['an empty expanded_url', (post) => {
    post.legacy.entities.urls[0].expanded_url = ' ';
  }],
  ['a non-string expanded_url', (post) => {
    post.legacy.entities.urls[0].expanded_url = 42;
  }],
]) {
  test(`an own post with ${name} makes the result incomplete`, async () => {
    assertUnreadable(await withFirstPost(fixture('user-tweets-page-1.json'), change));
  });
}

for (const [name, change] of [
  ['a t.co link without note urls', (note) => {
    note.text += ' https://t.co/article';
    delete note.entity_set.urls;
  }],
  ['note urls that are not a list', (note) => {
    note.entity_set.urls = {};
  }],
  ['null note urls', (note) => {
    note.entity_set.urls = null;
  }],
  ['a note link without expanded_url', (note) => {
    note.entity_set.urls = [{ url: 'https://t.co/long' }];
  }],
]) {
  test(`an own long post with ${name} makes the result incomplete`, async () => {
    assertUnreadable(await withFirstPost(notePage(), (post) => {
      change(post.note_tweet.note_tweet_results.result);
    }));
  });
}

test('media t.co links do not need an expanded article link', async () => {
  const body = await fixture('user-tweets-page-1.json');
  const [withLink, mediaOnly] = body.data.user.result.timeline_v2.timeline.instructions[0].entries
    .slice(0, 2)
    .map((entry) => entry.content.itemContent.tweet_results.result.legacy);
  const media = [{ url: 'https://t.co/photo', expanded_url: 'https://x.com/fixture_account/status/1/photo/1' }];
  withLink.full_text = 'Newest article https://t.co/newest https://t.co/photo';
  withLink.entities.media = media;
  mediaOnly.full_text = 'Photo only https://t.co/photo';
  mediaOnly.entities = { urls: [], media };
  const { posts } = parseUserTweetsPayload(body, account);

  assert.deepEqual(posts.map((post) => post.urls), [['https://example.invalid/articles/newest'], []]);
});

test('a long post without note link entities keeps its legacy links', async () => {
  const body = await withFirstPost(notePage(), (post) => {
    delete post.note_tweet.note_tweet_results.result.entity_set;
  });
  const { posts } = parseUserTweetsPayload(body, account);

  assert.deepEqual(posts[0].urls, ['https://example.invalid/legacy']);
});

test('uses note_tweet text and expanded URLs for long posts', () => {
  const parsed = parseUserTweetsPayload(notePage(), account);

  assert.equal(parsed.posts[0].text, 'The complete text of a synthetic long post');
  assert.deepEqual(parsed.posts[0].urls, [
    'https://example.invalid/legacy',
    'https://example.invalid/articles/long',
  ]);
});

test('recognizes only a UserTweets request without a cursor as the first page', () => {
  assert.equal(isFirstUserTweetsPage('https://api.x.invalid/UserTweets?variables=%7B%22count%22%3A20%7D'), true);
  assert.equal(isFirstUserTweetsPage('https://api.x.invalid/UserTweets?variables=%7B%22cursor%22%3A%22next%22%7D'), false);
  assert.equal(isFirstUserTweetsPage('https://api.x.invalid/UserTweets?variables=not-json'), false);
  assert.equal(isFirstUserTweetsPage('https://api.x.invalid/UserTweets'), false);
});

test('malformed variable shapes cannot establish the first timeline page', () => {
  for (const variables of [null, [], [{}], true, 20, '']) {
    const url = new URL('https://x.com/i/api/graphql/abc/UserTweets');
    url.searchParams.set('variables', JSON.stringify(variables));
    assert.equal(isFirstUserTweetsPage(url.href), false);
  }
});

test('maps profile timeline operations to the Posts and Replies tabs', () => {
  for (const [operation, tab] of [
    ['UserTweets', 'posts'], ['UserOriginalsTimeline', 'posts'],
    ['UserTweetsAndReplies', 'replies'], ['UserRepliesTimeline', 'replies'], ['HomeTimeline', ''],
  ]) {
    assert.equal(profileTab(`https://x.com/i/api/graphql/abc/${operation}?variables=%7B%7D`), tab, operation);
  }
  assert.equal(profileTab('not a url'), '');
});

test('reads link replies from a Replies tab that lists only conversations', async () => {
  const timeline = await collectFirstPage(fixture('user-replies-timeline.json'));

  assert.deepEqual(timeline.result().posts.map((post) => [post.id, post.urls, post.replyTo]), [
    ['900000000000001003', [], 'https://x.com/fixture_account/status/900000000000001002'],
    ['900000000000001002', ['https://example.invalid/articles/replied'], 'https://x.com/fixture_account/status/900000000000001001'],
    ['900000000000001001', [], undefined],
  ]);
  assert.equal(timeline.complete(), true);
});

for (const [name, text, entities] of [
  ['a media post', 'Headline https://t.co/photo', { media: [{ url: 'https://t.co/photo' }] }],
  ['a text post', 'Headline', {}],
]) {
  test(`${name} without a urls list has no links`, async () => {
    const body = await withFirstPost(fixture('user-tweets-page-1.json'), (post) => {
      Object.assign(post.legacy, { full_text: text, entities });
    });
    assert.deepEqual(parseUserTweetsPayload(body, account).posts[0].urls, []);
  });
}

test('reports why a timeline is incomplete', async () => {
  const continuation = createTimelineCollector({ ...account, cutoff });
  continuation.add(await fixture('user-tweets-page-2.json'));
  assert.equal(continuation.result().complete, false);
  assert.match(continuation.incompleteReason(), /first UserTweets page was not seen/);

  const timeline = await collectFirstPage(fixture('user-tweets-page-1.json'));
  assert.match(timeline.incompleteReason(), /cutoff/);
  assert.equal(timeline.failed(), false);

  timeline.fail('UserTweets returned HTTP 429');
  timeline.fail('a later failure');
  assert.equal(timeline.incompleteReason(), 'UserTweets returned HTTP 429');
  assert.equal(timeline.failed(), true);
});

for (const reason of [undefined, '']) {
  test(`a collection failure with ${reason === undefined ? 'no argument' : 'an empty message'} overrides completeness`, async () => {
    const timeline = await collectFirstPage(fixture('user-tweets-end.json'));
    assert.equal(timeline.result().complete, true);
    timeline.fail(reason);
    assert.equal(timeline.failed(), true);
    assert.equal(timeline.result().complete, false);
  });
}

test('a GraphQL pagination error makes the result incomplete', async () => {
  const timeline = await collectFirstPage(fixture('user-tweets-page-1.json'));
  const failedPage = await fixture('user-tweets-pagination-error.json');

  assert.throws(
    () => timeline.add(failedPage),
    /Synthetic pagination failure/,
  );

  assert.equal(timeline.result().complete, false);
  assert.match(timeline.incompleteReason(), /Synthetic pagination failure/);
});

test('parses a CreateTweet response with a rest_id', async () => {
  const result = parseCreateTweetResponse(await fixture('create-tweet-with-id.json'), 'fallback_account');

  assert.deepEqual(result, {
    id: '900000000000000601',
    url: 'https://x.com/fixture_account/status/900000000000000601',
  });
});

test('reads the CreateTweet handle like timeline posts, including the legacy field', () => {
  const body = {
    data: { create_tweet: { tweet_results: { result: {
      rest_id: '900000000000000602',
      core: { user_results: { result: { legacy: { screen_name: 'legacy_account' } } } },
    } } } },
  };

  assert.equal(
    parseCreateTweetResponse(body, 'fallback_account').url,
    'https://x.com/legacy_account/status/900000000000000602',
  );
});

test('a CreateTweet response with a malformed handle falls back to the username', () => {
  const body = { data: { create_tweet: { tweet_results: { result: {
    rest_id: '900000000000000602',
    core: { user_results: { result: { core: { screen_name: 'fixture_account/status/1' } } } },
  } } } } };

  assert.equal(
    parseCreateTweetResponse(body, 'fallback_account').url,
    'https://x.com/fallback_account/status/900000000000000602',
  );
});

test('rejects a CreateTweet response without a rest_id', async () => {
  const body = await fixture('create-tweet-without-id.json');

  assert.throws(
    () => parseCreateTweetResponse(body, 'fixture_account'),
    /X rejected the post: Synthetic rejection/,
  );
});

test('serializes post errors with click state, stage and caption outcome', async () => {
  const before = new Error('composer did not become ready');
  const after = new Error('X rejected the post: Synthetic rejection (after clicking post; it may be on X)');
  after.clicked = true;
  const video = Object.assign(new Error('video processing failed: {"message":"Synthetic encoding failure"}'), {
    stage: 'video', captions: 'none', fallbackReason: 'caption generation: ElevenLabs transcription returned HTTP 503',
  });

  assert.deepEqual(postErrorResponse(before), await fixture('post-error-before-click.json'));
  assert.deepEqual(postErrorResponse(after), await fixture('post-error-after-click.json'));
  assert.deepEqual(postErrorResponse(video), await fixture('post-error-video-stage.json'));
});

test('self-replies keep their parent and replies to others are skipped', () => {
  const { posts, oldestEntry } = parseUserTweetsPayload(replyPage(), account);

  assert.deepEqual(posts.map((post) => [post.id, post.replyTo]), [
    ['900000000000000901', undefined],
    ['900000000000000902', 'https://x.com/fixture_account/status/900000000000000901'],
  ]);
  assert.equal(posts[1].urls[0], 'https://example.invalid/articles/reply');
  // The skipped reply to another account still marks how far the timeline has been read.
  assert.equal(oldestEntry, Date.parse('2026-10-02T11:00:00.000Z'));
});

test('a reply with no parent author makes the result incomplete', () => {
  const body = replyPage();
  const legacy = moduleResult(body, 1).legacy;
  delete legacy.in_reply_to_user_id_str;
  delete legacy.in_reply_to_screen_name;
  assertUnreadable(body);
});

test('a missing reply parent fails closed except for own mention-led posts and other targets', async () => {
  for (const parentId of [undefined, null]) {
    for (const [userId, handle, text, unreadable] of [
      [account.ownId, undefined, 'Link reply', true],
      [undefined, 'Fixture_Account', 'Link reply', true],
      [account.ownId, account.username, '@fixture_account2 Link reply', true],
      [account.ownId, account.username, 'Hello @fixture_account', true],
      ['abc', undefined, '@fixture_account Own mention', true],
      [account.ownId, account.username, '@fixture_account Own mention', false],
      [undefined, 'Fixture_Account', '@Fixture_Account Own mention', false],
      ['100000000000000002', 'other_account', 'Reply to another account', false],
      [undefined, undefined, 'Top-level post', false],
    ]) {
      const body = unreadablePage((post) => {
        Object.assign(post.legacy, {
          in_reply_to_status_id_str: parentId,
          in_reply_to_user_id_str: userId,
          in_reply_to_screen_name: handle,
          full_text: text,
          entities: { urls: [{ expanded_url: 'https://example.invalid/articles/reply' }] },
        });
      });
      if (unreadable) {
        assertUnreadable(body);
      } else {
        const { posts, complete } = (await collectFirstPage(body)).result();
        assert.equal(complete, true);
        assert.deepEqual(posts.map((post) => [post.text, post.replyTo]), [[text, undefined]]);
      }
    }
  }
});

const parentID = moduleResult(replyPage(), 1).legacy.in_reply_to_status_id_str;
for (const [name, field, value] of [
  ['a malformed parent ID', 'in_reply_to_status_id_str', '1x2'],
  ['an empty parent ID', 'in_reply_to_status_id_str', ''],
  ['a numeric rather than string parent ID', 'in_reply_to_status_id_str', Number(parentID)],
  ['a parent ID inside an array', 'in_reply_to_status_id_str', [parentID]],
  ['a non-numeric parent user ID beside its own handle', 'in_reply_to_user_id_str', 'x'],
  ['a numeric rather than string parent user ID', 'in_reply_to_user_id_str', Number(account.ownId)],
  ['a non-string parent handle beside its own user ID', 'in_reply_to_screen_name', 5],
  ['a parent handle with a path beside its own user ID', 'in_reply_to_screen_name', 'fixture_account/status/1'],
]) {
  test(`a reply with ${name} makes the result incomplete`, () => {
    const body = replyPage();
    moduleResult(body, 1).legacy[field] = value;
    assertUnreadable(body);
  });
}

test('a reply is recognized as a self-reply by the parent user ID alone', () => {
  const body = replyPage();
  delete moduleResult(body, 1).legacy.in_reply_to_screen_name;
  const { posts } = parseUserTweetsPayload(body, account);
  assert.equal(posts[1].replyTo, 'https://x.com/fixture_account/status/900000000000000901');
});

test('a reply is recognized as a self-reply by the parent handle alone', () => {
  const body = replyPage();
  const { legacy } = moduleResult(body, 1);
  delete legacy.in_reply_to_user_id_str;
  legacy.in_reply_to_screen_name = 'Fixture_Account';
  const { posts } = parseUserTweetsPayload(body, { ...account, ownId: '' });
  assert.equal(posts[1].replyTo, 'https://x.com/Fixture_Account/status/900000000000000901');
});

test('a reply is recognized as a self-reply by the parent handle beside a null parent user ID', () => {
  const body = replyPage();
  moduleResult(body, 1).legacy.in_reply_to_user_id_str = null;
  const { posts } = parseUserTweetsPayload(body, account);
  assert.equal(posts[1].replyTo, 'https://x.com/fixture_account/status/900000000000000901');
});

test('a reply must be published under the requested post', () => {
  const body = (parent) => ({ data: { create_tweet: { tweet_results: { result: {
    rest_id: '900000000000000602',
    core: { user_results: { result: { core: { screen_name: 'fixture_account' } } } },
    legacy: parent === undefined ? {} : { in_reply_to_status_id_str: parent },
  } } } } });

  assert.equal(parseCreateTweetResponse(body('900000000000000601'), 'fixture_account', { inReplyTo: '900000000000000601' }).id, '900000000000000602');
  assert.throws(() => parseCreateTweetResponse(body('1'), 'fixture_account', { inReplyTo: '900000000000000601' }), /under post 1 instead/);
  assert.throws(() => parseCreateTweetResponse(body(), 'fixture_account', { inReplyTo: '900000000000000601' }), /under no post instead/);

  const withoutLegacy = body('900000000000000601');
  delete withoutLegacy.data.create_tweet.tweet_results.result.legacy;
  assert.throws(
    () => parseCreateTweetResponse(withoutLegacy, 'fixture_account', { inReplyTo: '900000000000000601' }),
    /under no post instead/,
  );
});

// X's new web client (x-web) returns these shapes; the fixtures follow responses captured from it.
function xWebPosts(body) {
  const timeline = body.data.user_result_by_screen_name.result;
  const tab = timeline.profile_user_originals_timeline || timeline.profile_user_replies_timeline;
  const results = [];
  for (const entry of tab.timeline.instructions.flatMap((instruction) => instruction.entries || [])) {
    const items = entry.content.items?.map((moduleItem) => moduleItem.item.content) || [entry.content.content];
    for (const content of items) if (content?.tweet_results) results.push(content.tweet_results.result);
  }
  return results;
}

async function xWebWith(name, id, change) {
  const body = await fixture(name);
  change(xWebPosts(body).find((post) => post.rest_id === id));
  return body;
}

test('reads x-web Posts tab pages, including media and text links', async () => {
  const timeline = await collectFirstPage(fixture('x-web-user-originals-timeline.json'));

  assert.deepEqual(timeline.result().posts.map((post) => [post.id, post.text, post.urls, post.createdAt]), [
    ['900000000000002001', 'Headline with photo https://t.co/photo', [], '2026-10-02T13:30:00.000Z'],
    ['900000000000002002', 'Text headline https://t.co/article', ['https://example.invalid/articles/text'], '2026-10-02T13:00:00.000Z'],
  ]);
  assert.equal(timeline.complete(), true);
});

test('reads x-web Replies tab conversations and skips replies to others', async () => {
  const timeline = await collectFirstPage(fixture('x-web-user-replies-timeline.json'));

  assert.deepEqual(timeline.result().posts.map((post) => [post.id, post.urls, post.replyTo]), [
    ['900000000000002102', ['https://example.invalid/articles/replied'], 'https://x.com/fixture_account/status/900000000000002101'],
    ['900000000000002101', [], undefined],
  ]);
  assert.equal(timeline.complete(), true);
});

for (const [name, id, change] of [
  ['an unlisted t.co link in its displayed text', '900000000000002002', (post) => { post.url_entities = []; }],
  ['a t.co link past its displayed text and no media', '900000000000002002', (post) => { post.details.display_text_range = [0, 13]; post.url_entities = []; }],
  ['a t.co link past its displayed text and malformed media', '900000000000002001', (post) => { post.media_entities2 = {}; }],
  ['no displayed text range', '900000000000002001', (post) => { delete post.details.display_text_range; }],
  ['a malformed displayed text range', '900000000000002001', (post) => { post.details.display_text_range = [0, '19']; }],
  ['malformed url entities', '900000000000002002', (post) => { post.url_entities = {}; }],
  ['no text', '900000000000002002', (post) => { delete post.details.full_text; }],
  ['no creation time', '900000000000002002', (post) => { delete post.details.created_at_ms; }],
  ['a creation time string', '900000000000002002', (post) => { post.details.created_at_ms = '1790946000000'; }],
  ['no details', '900000000000002002', (post) => { post.details = null; }],
  ['a displayed text range past its text', '900000000000002002', (post) => { post.details.display_text_range = [0, 99]; }],
  ['a displayed text range that starts after it ends', '900000000000002001', (post) => { post.details.display_text_range = [20, 19]; }],
  ['a trailing link beside a media item without a link', '900000000000002001', (post) => { post.media_entities2 = [{}]; }],
  ['a trailing link beside another post\'s media', '900000000000002001', (post) => {
    post.media_entities2[0].expanded_url = 'https://x.com/fixture_account/status/900000000000000009/photo/1';
  }],
  ['a second trailing link beside its media', '900000000000002001', (post) => { post.details.full_text += ' https://t.co/article'; }],
]) {
  test(`an own x-web post with ${name} makes the result incomplete`, async () => {
    assertUnreadable(await xWebWith('x-web-user-originals-timeline.json', id, change));
  });
}

for (const [name, change] of [
  ['no parent ID', (post) => { delete post.reply_to_results.rest_id; }],
  ['a malformed parent ID', (post) => { post.reply_to_results.rest_id = 'abc'; }],
  ['no parent author', (post) => { delete post.reply_to_user_results; }],
  ['only a parent author', (post) => { delete post.reply_to_results; }],
]) {
  test(`an x-web reply with ${name} makes the result incomplete`, async () => {
    assertUnreadable(await xWebWith('x-web-user-replies-timeline.json', '900000000000002102', change));
  });
}

test('an x-web post is attributed by its author user ID alone', async () => {
  const body = await xWebWith('x-web-user-originals-timeline.json', '900000000000002002', (post) => {
    delete post.core.user_results.result.core;
  });
  const timeline = await collectFirstPage(body);
  assert.deepEqual(timeline.result().posts.map((post) => [post.id, post.url]), [
    ['900000000000002001', 'https://x.com/fixture_account/status/900000000000002001'],
    ['900000000000002002', 'https://x.com/fixture_account/status/900000000000002002'],
  ]);
});

test('an x-web post with a malformed author user ID makes the result incomplete', async () => {
  const body = await xWebWith('x-web-user-originals-timeline.json', '900000000000002002', (post) => {
    post.core.user_results.result.rest_id = 1;
  });
  assertUnreadable(body, /without a readable author/);
});

test('an x-web repost is not an own post', async () => {
  const body = await xWebWith('x-web-user-originals-timeline.json', '900000000000002002', (post) => {
    post.retweeted_status_results = { result: { rest_id: '900000000000000009' } };
  });
  const timeline = await collectFirstPage(body);
  assert.deepEqual(timeline.result().posts.map((post) => post.id), ['900000000000002001']);
});

test('an unknown x-web entry type makes the result incomplete', async () => {
  const body = await fixture('x-web-user-originals-timeline.json');
  body.data.user_result_by_screen_name.result.profile_user_originals_timeline.timeline.instructions[1].entries[0].content.__typename = 'TimelineTimelineCarousel';
  assertUnreadable(body, /unknown entry type: TimelineTimelineCarousel/);
});

test('an x-web page with only cursors reaches the end of the timeline', async () => {
  const body = await fixture('x-web-user-originals-timeline.json');
  const add = body.data.user_result_by_screen_name.result.profile_user_originals_timeline.timeline.instructions[1];
  add.entries = add.entries.filter((entry) => entry.content.__typename === 'TimelineTimelineCursor');
  const timeline = await collectFirstPage(body);
  assert.deepEqual(timeline.result(), { posts: [], complete: true });
});

test('an x-web first page sends a null cursor', () => {
  const page = (variables) => `https://api.x.invalid/graphql/abc/UserOriginalsTimeline?variables=${encodeURIComponent(JSON.stringify(variables))}`;
  assert.equal(isFirstUserTweetsPage(page({ screenName: 'fixture_account', count: 40, cursor: null })), true);
  assert.equal(isFirstUserTweetsPage(page({ screenName: 'fixture_account', count: 40, cursor: 'next' })), false);
  assert.equal(isFirstUserTweetsPage(page({ screenName: 'fixture_account', count: 40, cursor: '' })), false);
  assert.equal(profileTab(page({})), 'posts');
});

test('an x-web reply must be published under the requested post', () => {
  const body = (parent) => ({ data: { create_tweet: { tweet_results: { result: {
    rest_id: '900000000000000602',
    core: { user_results: { result: { core: { screen_name: 'fixture_account' } } } },
    details: { full_text: 'Link' },
    ...(parent !== undefined && { reply_to_results: { rest_id: parent } }),
  } } } } });

  assert.equal(parseCreateTweetResponse(body('900000000000000601'), 'fixture_account', { inReplyTo: '900000000000000601' }).id, '900000000000000602');
  assert.throws(() => parseCreateTweetResponse(body('1'), 'fixture_account', { inReplyTo: '900000000000000601' }), /under post 1 instead/);
  assert.throws(() => parseCreateTweetResponse(body(), 'fixture_account', { inReplyTo: '900000000000000601' }), /under no post instead/);
});
