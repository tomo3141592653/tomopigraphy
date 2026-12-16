#!/usr/bin/env node
// 目録 docs/data/artworks.json（手元の正本）を S3 に置く。サイトは S3 の data/artworks.json を読む。
// git への commit / push は要らない（S3 に書いた時点でサイトに出る）。
//
//   node scripts/publish.js                 # 目録と、トップのカード画像 og/latest.jpg を更新
//   node scripts/publish.js --pages ID ...  # 加えて、その写真のページ p/<id>.html を置く
//   node scripts/publish.js --all-pages     # 加えて、全写真のページを置き直す
//
// トップの写真が変わったときだけ、docs/index.html の og:image / twitter:image の ?v= を書き替えて push する
// （X はカードの画像を URL ごとに使い回すので、URL が同じままだと前の写真が出続ける）。
//
// 履歴はバケットのバージョニングで残る（古い目録に戻すときは S3 の以前のバージョンから）。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const AWS = require('aws-sdk');
const { pageHtml } = require('./photo-pages');

const ROOT = path.join(__dirname, '..');
const ARTWORKS = path.join(ROOT, 'docs/data/artworks.json');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/config.json'), 'utf8'));
const BUCKET = config.s3.bucket;
const CDN = config.s3.cdnDomain.replace(/\/$/, '');

if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    AWS.config.update({ region: process.env.AWS_REGION || 'ap-northeast-1' });
} else {
    AWS.config.update({ region: 'ap-northeast-1', credentials: new AWS.SharedIniFileCredentials() });
}
const s3 = new AWS.S3({ region: config.s3.region });

// S3 は送るときに圧縮しないので、gzip で置いて Content-Encoding を付ける（目録 1MB → 約46KB）
const put = (Key, Body, ContentType, CacheControl) =>
    s3.putObject({ Bucket: BUCKET, Key, Body: zlib.gzipSync(Body, { level: 9 }), ContentEncoding: 'gzip',
                   ContentType, CacheControl }).promise();

function withCardImage(html, url) {
    const tags = `<meta property="og:image" content="${url}">\n<meta name="twitter:image" content="${url}">`;
    return html.replace(/<meta property="og:image" content="[^"]*">(\n<meta name="twitter:image" content="[^"]*">)?/, tags);
}

// カードの画像の URL に、トップの写真ごとに変わる ?v= を付けて公開する。失敗しても写真の公開は済んでいるので止めない
function bumpCard(src, log) {
    const file = path.join(ROOT, 'docs/index.html');
    const v = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
    const before = fs.readFileSync(file, 'utf8');
    const after = withCardImage(before, `${CDN}/og/latest.jpg?v=${v}`);
    const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        if (after !== before) {
            fs.writeFileSync(file, after);
            git('commit', '-m', 'トップのカード画像を最新の写真に', '--only', '--', 'docs/index.html');
        }
        if (git('log', '--oneline', '@{u}..HEAD', '--', 'docs/index.html').trim()) {   // 前回 push できなかった分も出す
            git('push');
            log('✅ X などに出る画像を最新の写真にした');
        }
    } catch (e) {
        log(`⚠️ X などに出る画像の更新を push できなかった: ${(e.stderr || e.message).toString().trim()}`);
    }
}

async function publish({ pages = [], allPages = false, log = console.log } = {}) {
    const body = fs.readFileSync(ARTWORKS, 'utf8');
    const data = JSON.parse(body);   // 壊れた JSON を上げない
    const arts = (data.artworks || []).filter(a => a && a.id && a.original);
    // 手元は読みやすい形のまま、S3 には空白を詰めて置く
    await put('data/artworks.json', JSON.stringify(data), 'application/json; charset=utf-8', 'no-cache');
    log(`✅ 目録を S3 に置いた（${arts.length} 枚）`);

    // トップページのカード画像: いちばん新しく足した写真（目録の先頭）を固定の名前に写す
    const top = arts[0];
    const r = (top && top.responsive) || {};
    const src = top && (r['1280'] || r['1024'] || top.original);
    if (src && src.startsWith(CDN + '/')) {
        // CopySource はヘッダーで送るので、日本語などのキーは区切りごとに URL エンコードする
        let key = src.slice(CDN.length + 1);
        try { key = decodeURIComponent(key); } catch (e) { /* もともと生のキー */ }
        const copySource = `${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
        await s3.copyObject({
            Bucket: BUCKET, Key: 'og/latest.jpg', CopySource: copySource,
            MetadataDirective: 'REPLACE', ContentType: 'image/jpeg', CacheControl: 'max-age=300',
        }).promise();
        bumpCard(src, log);
    }

    const want = allPages ? arts : arts.filter(a => pages.includes(a.id));
    for (const a of want) {
        await put(`p/${a.id}.html`, pageHtml(a), 'text/html; charset=utf-8', 'max-age=300');
    }
    if (want.length) log(`✅ 写真のページを ${want.length} 枚ぶん S3 に置いた`);
}

module.exports = { publish, withCardImage, CDN };

if (require.main === module) {
    const args = process.argv.slice(2);
    const i = args.indexOf('--pages');
    const pages = i >= 0 ? args.slice(i + 1) : [];
    publish({ pages, allPages: args.includes('--all-pages') }).catch(e => {
        console.error('❌ S3 に置けなかった:', e.message);
        process.exit(1);
    });
}
