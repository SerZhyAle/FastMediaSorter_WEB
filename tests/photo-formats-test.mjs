import assert from 'node:assert/strict';
import { isPlatformPhotoName } from '../web/data/image-codecs.js';

// F081 (FMSWEB-0093): the HEIC/HEIF/AVIF reason-line decision, MEDIA-VIEWER 1.2 rules 8.1 and 6.

let passed = 0;
function check(name, run) {
  run();
  passed += 1;
  console.log(`ok ${name}`);
}

check('platform photo names cover the HEIC, HEIF and AVIF spellings', () => {
  for (const name of ['a.heic', 'b.HEIC', 'c.heif', 'd.Heif', 'e.avif', 'f.AVIF', 'g.x.heic']) {
    assert.equal(isPlatformPhotoName(name), true, name);
  }
});

check('other image, document and edge-case names are not platform photos', () => {
  for (const name of ['a.jpg', 'b.jpeg', 'c.png', 'd.webp', 'e.gif', 'f.jxl', 'g.hif', 'h.txt', 'i.pdf', 'j.bmp', 'no-extension', 'heic', 'heic.jpg', '']) {
    assert.equal(isPlatformPhotoName(name), false, name);
  }
});

console.log(`PHOTO-FORMATS: PASS (${passed} checks)`);
