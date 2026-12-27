# Libraries in this folder

They are copied here unchanged, so the site has no build step and loads nothing from other addresses.

| File | What | Version | License |
| --- | --- | --- | --- |
| `zip-2.29.0.js` | [zip.js](https://github.com/gildas-lormeau/zip.js) by Gildas Lormeau, writes zip archives | 2.29.0 | BSD-3-Clause, in `zip-LICENSE.txt` |
| `qrcode.js` | [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase | see the file | MIT, in the file |

`zip-2.29.0.js` is `dist/zip-core-external.min.js` from <https://registry.npmjs.org/@zip.js/zip.js/-/zip.js-2.29.0.tgz>.
Its SHA-256 is `c6be35b407a990a534fa39b187bbe0c26356adb648777cd90c2df04de67c1519`.

To update it: check the [advisories](https://github.com/gildas-lormeau/zip.js/security/advisories), take the same file
from the new version, put the version in its name, then change that name and the checksum here, in `public/zipper.js`,
in `public/sw.js` and in `test/unit/folders.test.mjs`. The name has the version because browsers keep these files for a week.
