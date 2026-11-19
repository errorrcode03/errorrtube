const assert = require('assert');
const folderArtwork = require('../folderArtwork');
const fs = require('fs');
const path = require('path');

async function runTests() {
  console.log('======================================================');
  console.log('  Testing Entertainment Thumbnail Generation & Assignment');
  console.log('======================================================\n');

  // 1. Verify generateEntertainmentSvg types and output
  console.log('[1/5] Testing procedural entertainment SVG generator...');
  const movieSvg = folderArtwork.generateEntertainmentSvg('Inception 2010 1080p BluRay', 'MKV');
  assert(movieSvg.includes('<svg'), 'Movie SVG should be an SVG');
  assert(movieSvg.includes('CINEMA MOVIE'), 'Movie SVG should have CINEMA MOVIE badge');
  assert(movieSvg.includes('MKV'), 'Movie SVG should include extension');
  assert(movieSvg.includes('Inception 2010'), 'Movie SVG should clean up technical tags');

  const cartoonSvg = folderArtwork.generateEntertainmentSvg('Shinchan Cartoon Episode 45', 'MP4');
  assert(cartoonSvg.includes('ANIMATED CARTOON'), 'Cartoon SVG should have ANIMATED CARTOON badge');

  const seriesSvg = folderArtwork.generateEntertainmentSvg('Mirzapur Season 3 Episode 1', 'MKV');
  assert(seriesSvg.includes('WEB SERIES'), 'Series SVG should have WEB SERIES badge');

  const specialCharsSvg = folderArtwork.generateEntertainmentSvg('<script>alert("xss")</script> & "test"');
  assert(!specialCharsSvg.includes('<script>'), 'SVG must safely escape XML tags');
  assert(specialCharsSvg.includes('&lt;script&gt;'), 'SVG must contain escaped entities');
  console.log('  ✓ Procedural SVG generator properly classifies Movies, Cartoons, and Web Series\n');

  // 2. Verify folder_artwork.json data integrity
  console.log('[2/5] Verifying persistent folder_artwork.json has no contaminated entries...');
  const jsonPath = path.join(__dirname, '../data/folder_artwork.json');
  const storedData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

  const contaminatedPatterns = [
    'Reichstag_building',
    'Mohsen-farzi',
    'Olivetti_Lettera',
    'Mont_Blanc',
    'Biratunga',
    'TV_Guide_Channel_Hardware',
    'Goldfinger123',
    'Sureshsharmaptv63',
    'List_of_all_scams',
    'Bollywood_Showstoppers'
  ];

  for (const [key, val] of Object.entries(storedData)) {
    const url = typeof val === 'string' ? val : val?.url;
    for (const bad of contaminatedPatterns) {
      assert(!url.includes(bad), `Entry "${key}" still has contaminated URL: ${url}`);
    }
  }
  console.log('  ✓ All entries in folder_artwork.json are clean entertainment media\n');

  // 3. Test Auto-Assignment for Web Series
  console.log('[3/5] Testing auto-assignment for Web Series...');
  const seriesToTest = ['Berlin', 'Farzi', 'Panchayat', 'Mirzapur', 'Scam 1992', 'Under the Dome'];
  for (const name of seriesToTest) {
    const artworkUrl = await folderArtwork.getOrFetchFolderArtwork(name);
    assert(artworkUrl, `Should auto-assign thumbnail for web series: ${name}`);
    assert(!contaminatedPatterns.some(b => artworkUrl.includes(b)), `Assigned thumbnail for ${name} must not be contaminated: ${artworkUrl}`);
    console.log(`  ✓ ${name} -> ${artworkUrl}`);
  }
  console.log('');

  // 4. Test Auto-Assignment for Cartoons
  console.log('[4/5] Testing auto-assignment for Cartoons...');
  const cartoonsToTest = ['Shinchan', 'Tom and Jerry', 'Shaun the Sheep', 'Cartoons'];
  for (const name of cartoonsToTest) {
    const artworkUrl = await folderArtwork.getOrFetchFolderArtwork(name);
    assert(artworkUrl, `Should auto-assign thumbnail for cartoon: ${name}`);
    console.log(`  ✓ ${name} -> ${artworkUrl}`);
  }
  console.log('');

  // 5. Test Auto-Assignment for Movies
  console.log('[5/5] Testing auto-assignment for Movies...');
  const moviesToTest = ['Marvel Movies', 'Hollywood', 'Bollywood'];
  for (const name of moviesToTest) {
    const artworkUrl = await folderArtwork.getOrFetchFolderArtwork(name);
    assert(artworkUrl, `Should auto-assign thumbnail for movie collection: ${name}`);
    console.log(`  ✓ ${name} -> ${artworkUrl}`);
  }
  console.log('');

  console.log('======================================================');
  console.log('  ALL ENTERTAINMENT THUMBNAIL TESTS PASSED! 🎉');
  console.log('======================================================\n');
}

runTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
