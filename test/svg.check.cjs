'use strict';
const fs = require('fs');
const s = fs.readFileSync('assets/fairy-eye.svg', 'utf8');
const open = (s.match(/<(?!\/|!|\?)[a-zA-Z][^>]*?(?<!\/)>/g) || []).length;
const close = (s.match(/<\//g) || []).length;
const self = (s.match(/\/>/g) || []).length;
console.log('open', open, 'close', close, 'self', self, 'balanced', open === close);
console.log('has viewBox', s.includes('viewBox="0 0 64 64"'));
console.log('has aria-label', s.includes('aria-label'));
console.log('bytes', Buffer.byteLength(s));
// 用 DOMParser 不可用，改用宽松检查：每个 id 都定义且被引用
const ids = [...s.matchAll(/id="(vmf\w+)"/g)].map((m) => m[1]);
const refs = [...s.matchAll(/url\(#(vmf\w+)\)/g)].map((m) => m[1]);
console.log('ids', ids.join(','));
console.log('refs', [...new Set(refs)].join(','));
console.log('all refs defined:', refs.every((r) => ids.includes(r)));
