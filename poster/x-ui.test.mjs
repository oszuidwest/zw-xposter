import assert from 'node:assert/strict';
import test from 'node:test';
import xUI from './x-ui.json' with { type: 'json' };

test('media upload banners match both languages with or without a period', () => {
  const pattern = new RegExp(xUI.mediaUploadFailedPattern, 'i');
  for (const message of ['Some of your media failed to upload', 'Een deel van je media kon niet worden geüpload']) {
    for (const ending of ['', '.']) {
      assert.equal(pattern.test(message + ending), true);
      assert.equal(pattern.test((message + ending).toUpperCase()), true);
    }
    assert.equal(pattern.test(`Prefix ${message}`), false);
    assert.equal(pattern.test(`${message} suffix`), false);
    assert.equal(pattern.test(`${message}..`), false);
  }
  assert.equal(pattern.test(''), false);
});

test('the login code pattern matches only the code screen heading', () => {
  const pattern = new RegExp(xUI.loginCodePattern, 'i');
  assert.equal(pattern.test('We hebben je een beveiligingscode gestuurd'), true);
  assert.equal(pattern.test('We sent you a code'), true);
  assert.equal(pattern.test('De code is naar d***k@z***.nl gestuurd'), false);
});

test('composer and caption buttons match both web clients exactly', () => {
  const cases = {
    postButtonPattern: [['Post', 'Posten', 'Beantwoorden', 'Reply'], ['Post plannen', 'Nog een post toevoegen', 'Posts', '']],
    discardDraftPattern: [['Verwijderen', 'Discard'], ['test.png verwijderen', 'Opslaan', '']],
    captionDonePattern: [['Gereed', 'Opslaan', 'Done', 'Save'], ['Post opslaan?', '']],
    captionRemovePattern: [['Bijschriften verwijderen', 'Ondertitels verwijderen', 'Remove captions'], ['test.mp4 verwijderen']],
    captionAttachedPattern: [['Transcripties', 'Nederlands', 'video.nl.srt'], ['Ondertitelbestand (.srt) uploaden', 'videoxnlxsrt', 'other.srt']],
    captionUploadPattern: [['Ondertitelbestand (.srt) uploaden', 'Ondertitelbestand: video.nl.srt'], ['Media toevoegen']],
  };
  for (const [name, [matches, others]] of Object.entries(cases)) {
    const pattern = new RegExp(xUI[name], 'i');
    for (const text of matches) assert.equal(pattern.test(text), true, `${name}: ${text}`);
    for (const text of others) assert.equal(pattern.test(text), false, `${name}: ${text}`);
  }
});
