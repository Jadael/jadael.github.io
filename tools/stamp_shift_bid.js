// Run after any edit to shift_bid.html: node tools/stamp_shift_bid.js
// Writes the script and style hashes into the page's security policy, then records the file's SHA-256.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const file = path.join(__dirname, '..', 'shift_bid.html');
const sha = text => createHash('sha256').update(text, 'utf8').digest('base64');

function stamp(source) {
    const html = source.replace(/\r\n/g, '\n');
    const list = tag => [...html.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'g'))]
        .map(m => `'sha256-${sha(m[1])}'`).join(' ');
    const policy = `default-src 'none'; script-src ${list('script')}; style-src ${list('style')}; ` +
        `img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
    return html.replace(/(http-equiv="Content-Security-Policy" content=")[^"]*(")/, (_, a, b) => a + policy + b);
}
const fileHash = html => createHash('sha256').update(html, 'utf8').digest('hex') + '  shift_bid.html\n';

if (require.main === module) {
    const html = stamp(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, html);
    fs.writeFileSync(path.join(__dirname, '..', 'shift_bid.sha256.txt'), fileHash(html));
}
module.exports = { stamp, fileHash };
