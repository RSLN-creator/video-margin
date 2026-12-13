'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseCommonsResponse } = require('../adapters/wikimedia-image-search');

test('Commons 返回解析出直链、尺寸与许可', () => {
  const payload = {
    query: {
      pages: {
        1: {
          title: 'File:NPN transistor symbol.svg',
          imageinfo: [{
            url: 'https://upload.wikimedia.org/a.png',
            thumburl: 'https://upload.wikimedia.org/thumb/a.png',
            thumbwidth: 1200,
            thumbheight: 800,
            descriptionurl: 'https://commons.wikimedia.org/wiki/File:A',
            extmetadata: {
              LicenseShortName: { value: 'CC BY-SA 4.0' },
              LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0' },
              Artist: { value: '<a href="x">Someone</a>' },
              ObjectName: { value: 'NPN symbol' },
            },
          }],
        },
      },
    },
  };
  const results = parseCommonsResponse(payload, 5);
  assert.equal(results.length, 1);
  assert.equal(results[0].imageUrl, 'https://upload.wikimedia.org/thumb/a.png');
  assert.equal(results[0].licenseText, 'CC BY-SA 4.0');
  assert.equal(results[0].author, 'Someone');
  assert.equal(results[0].width, 1200);
  assert.equal(results[0].mime, 'image/png');
  assert.equal(results[0].provider, 'wikimedia');
});

test('没有 imageinfo 的页面被跳过，不伪造结果', () => {
  assert.deepEqual(parseCommonsResponse({ query: { pages: { 1: { title: 'File:x' } } } }), []);
  assert.deepEqual(parseCommonsResponse(null), []);
});

test('site: 过滤后缀被去掉，Commons 只收主题词', () => {
  const { stripSiteFilters } = require('../adapters/wikimedia-image-search');
  assert.equal(
    stripSiteFilters('NPN transistor symbol (site:commons.wikimedia.org OR site:upload.wikimedia.org)'),
    'NPN transistor symbol',
  );
  assert.equal(stripSiteFilters('BJT symbol site:commons.wikimedia.org'), 'BJT symbol');
});

test('被截断的 site: 后缀也能清干净', () => {
  const { stripSiteFilters } = require('../adapters/wikimedia-image-search');
  assert.equal(stripSiteFilters('NPN transistor symbol (site:commons.wikimedia.org OR site:upload.wikimedia.org OR site:openstax'), 'NPN transistor symbol');
});

test('中英混合检索词只留拉丁部分', () => {
  const { latinQueryOnly } = require('../adapters/wikimedia-image-search');
  assert.equal(latinQueryOnly('NPN transistor symbol 示意图'), 'NPN transistor symbol');
  assert.equal(latinQueryOnly('NPN 晶体管 符号'), 'NPN 晶体管 符号');
});

test('GIF 候选被跳过，不白下载一次再失败', () => {
  const payload = { query: { pages: { 1: { title: 'File:x.gif', imageinfo: [{ url: 'https://upload.wikimedia.org/x.gif', descriptionurl: 'https://commons.wikimedia.org/wiki/File:x' }] } } } };
  assert.deepEqual(parseCommonsResponse(payload), []);
});
