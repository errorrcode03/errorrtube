/**
 * Focused regression tests for catalog display-title suggestions.
 */
const assert = require('assert');
const {
  suggestDisplayTitle,
  detectEpisode,
  extractYear,
  isMeaningfulFolderName,
  cleanFolderName,
  stripExtension
} = require('../catalogTitle');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok ${name}`);
}

console.log('\nerrorrTube catalog title suggestions\n');

check('strips extension and release tags while keeping the year', () => {
  const result = suggestDisplayTitle({ driveName: 'The.Dark.Knight.2008.1080p.BluRay.x264-YTS.MX.mkv' });
  assert.strictEqual(result.title, 'The Dark Knight 2008');
  assert.strictEqual(result.needsReview, false);
  assert.strictEqual(result.year, 2008);
});

check('keeps season and episode markers and derives a series category', () => {
  const result = suggestDisplayTitle({ driveName: 'Shaun.The.Sheep.S02E20.720p.mkv' });
  assert.strictEqual(result.title, 'Shaun The Sheep S02E20');
  assert.strictEqual(result.episodeLabel, 'S02E20');
  assert.strictEqual(result.category, 'Shaun The Sheep');
});

check('recognizes E-only episode markers', () => {
  const result = suggestDisplayTitle({ driveName: 'Crayon shin-chan E032.mkv' });
  assert.strictEqual(result.title, 'Crayon shin-chan E032');
  assert.strictEqual(result.episode.episode, 32);
  assert.strictEqual(result.category, 'Crayon shin-chan');
});

check('handles underscore-separated episode words', () => {
  const result = suggestDisplayTitle({
    driveName: 'Shin_Chan_S13_–_Episode_1_–_I_dont_like_su_su_calligraphy_is_interesting.mkv'
  });
  assert.strictEqual(result.title, 'Shin Chan S13 – Episode 1 – I dont like su su calligraphy is interesting');
  assert.strictEqual(result.category, 'Shin Chan S13');
});

check('removes bracketed language and uploader tags', () => {
  const result = suggestDisplayTitle({
    driveName: 'Shinchan S11E32 576p Multi Audio [Hindi-Tamil-Telugu] [DeadT.mkv'
  });
  assert.strictEqual(result.title, 'Shinchan S11E32');
});

check('preserves dashes inside meaningful titles', () => {
  const result = suggestDisplayTitle({ driveName: 'Tom and Jerry 156 - Cannery Rodent (1967).mp4' });
  assert.strictEqual(result.title, 'Tom and Jerry 156 - Cannery Rodent (1967)');
});

check('falls back to the original filename and flags review for numeric names', () => {
  const result = suggestDisplayTitle({ driveName: '1985513_480.mp4' });
  assert.strictEqual(result.title, '1985513_480.mp4');
  assert.strictEqual(result.needsReview, true);
  assert(result.confidence < 0.5);
});

check('uses embedded media title when the filename carries no signal', () => {
  const result = suggestDisplayTitle({ driveName: '1985513_480.mp4', mediaTitle: 'The Quiet Valley' });
  assert.strictEqual(result.title, 'The Quiet Valley');
  assert.strictEqual(result.needsReview, false);
});

check('uses the folder name as a category fallback', () => {
  const result = suggestDisplayTitle({ driveName: 'Episode 04.mp4', folderName: 'Studio Ghibli' });
  assert.strictEqual(result.category, 'Studio Ghibli');
});

check('ignores generic folder names', () => {
  assert.strictEqual(isMeaningfulFolderName('My Drive'), false);
  assert.strictEqual(isMeaningfulFolderName('Shared Library'), false);
  assert.strictEqual(isMeaningfulFolderName('shinchan'), true);
  assert.strictEqual(cleanFolderName('My Drive'), '');
  assert.strictEqual(cleanFolderName('Shinchan'), 'Shinchan');
});

check('extracts years and episodes deterministically', () => {
  assert.strictEqual(extractYear('Movie 1999 remaster'), 1999);
  assert.strictEqual(extractYear('No year here'), null);
  assert.strictEqual(detectEpisode('Show 1x04 Pilot').episode, 4);
  assert.strictEqual(detectEpisode('Show D02E27').season, 2);
  assert.strictEqual(detectEpisode('No episode'), null);
});

check('strips only video extensions', () => {
  assert.strictEqual(stripExtension('Movie.MP4'), 'Movie');
  assert.strictEqual(stripExtension('notes.txt'), 'notes.txt');
});

check('is idempotent for already-clean titles', () => {
  const once = suggestDisplayTitle({ driveName: 'The Dark Knight 2008.mkv' });
  const twice = suggestDisplayTitle({ driveName: `${once.title}.mkv` });
  assert.strictEqual(twice.title, once.title);
});

console.log(`\n${passed} catalog title checks passed\n`);
