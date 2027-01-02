#!/usr/bin/env node
// 載せている写真の画像を、別の画像に差し替える（作品の id・題・日付・並びはそのまま）。
//
//   node scripts/replace.js <作品id> <画像ファイル> [--dry-run]
//
// 投稿ページで「似た写真がもう載っている」と出たときに、載っている方を手元の良いコマで置き換えるためのもの
// （2026-12-15 朋義さん「重複テストしてるけど『差し替え』ってオプションあってもいいかもね」）。
// 画像は upload.js と同じ大きさの組（原寸・サムネイル・WebP・640〜2560w）を作り、名前に _r<時刻> を付けた
// 新しいキーに置く。S3 の画像は1年キャッシュするので、同じキーに上書きすると見る人のブラウザに古い画像が残る。
// 前の画像は消さない。目録 docs/data/artworks.json は書き換える前に docs/data/artworks.before-replace-<時刻>.json に控え、
// 作品には replaced（差し替えた日）と replacedFrom（前の原寸の URL）を残す。
const fs = require('fs');
const path = require('path');
const AWS = require('aws-sdk');
const sharp = require('sharp');
const heicConvert = require('heic-convert');

const ROOT = path.join(__dirname, '..');
const ARTWORKS = path.join(ROOT, 'docs/data/artworks.json');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/config.json'), 'utf8'));
const CDN = config.s3.cdnDomain.replace(/\/$/, '');
AWS.config.update({ region: 'ap-northeast-1', credentials: new AWS.SharedIniFileCredentials() });
const s3 = new AWS.S3({ region: config.s3.region });
const SIZES = [640, 768, 1024, 1280, 1536, 1920, 2560];

const args = process.argv.slice(2).filter(a => a !== '--dry-run');
const dry = process.argv.includes('--dry-run');
const [id, file] = args;

const put = (Key, Body, ContentType) => dry ? Promise.resolve() :
    s3.upload({ Bucket: config.s3.bucket, Key, Body, ContentType, CacheControl: 'max-age=31536000' }).promise();

async function main() {
    if (!id || !file) throw new Error('使い方: node scripts/replace.js <作品id> <画像ファイル> [--dry-run]');
    if (!fs.existsSync(file)) throw new Error(`画像がありません: ${file}`);
    const data = JSON.parse(fs.readFileSync(ARTWORKS, 'utf8'));
    const a = data.artworks.find(x => x.id === id);
    if (!a) throw new Error(`目録にその作品がありません: ${id}`);
    const m = a.original.match(/\/originals\/(\d{4}\/\d{2})\//);
    if (!m) throw new Error(`置き場が読めません: ${a.original}`);
    const base = m[1];
    const tag = '_r' + new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    // 向きは EXIF に合わせて起こしてから作る（サイトの他の画像と同じく、画素の向きで見せる）
    let src = fs.readFileSync(file);
    // sharp は HEIC を読めないので、upload.js と同じく先に JPEG にする（名前が .HEIC で中身が JPEG のものはそのまま）
    const isJpegData = src.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    if (!isJpegData && /\.hei[cf]$/i.test(file)) src = Buffer.from(await heicConvert({ buffer: src, format: 'JPEG', quality: 0.95 }));
    const buf = await sharp(src).rotate().jpeg({ quality: config.image.jpegQuality }).toBuffer();
    const img = sharp(buf);
    const meta = await img.metadata();
    const { data: px } = await sharp(buf).resize(1, 1).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const k = {
        original: `originals/${base}/${id}${tag}.jpg`,
        thumbnail: `thumbnails/${base}/${id}${tag}_thumb.jpg`,
        webp: `webp/${base}/${id}${tag}.webp`,
    };
    console.log(`📸 差し替え: ${id}（${(a.dimensions || {}).width}x${(a.dimensions || {}).height} → ${meta.width}x${meta.height}）`);
    await put(k.original, buf, 'image/jpeg');
    console.log('✅ 原寸を置いた');
    await put(k.thumbnail, await img.clone().resize(300, 300, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: config.image.jpegQuality }).toBuffer(), 'image/jpeg');
    await put(k.webp, await img.clone().webp({ quality: config.image.webpQuality }).toBuffer(), 'image/webp');
    console.log('✅ サムネイルと WebP を置いた');
    const responsive = {};
    for (const size of SIZES) {
        if (size > meta.width) continue;
        const key = `responsive/${base}/${id}${tag}_${size}w.jpg`;
        await put(key, await img.clone().resize(size, null, { fit: 'inside', withoutEnlargement: true, fastShrinkOnLoad: false })
            .jpeg({ quality: config.image.jpegQuality }).toBuffer(), 'image/jpeg');
        responsive[size] = `${CDN}/${key}`;
    }
    console.log(`✅ 幅ごとの画像を置いた（${Object.keys(responsive).join('・')}）`);
    if (dry) { console.log('試し: S3・目録は触っていない'); return; }
    const replacedFrom = a.original;
    Object.assign(a, {
        original: `${CDN}/${k.original}`, thumbnail: `${CDN}/${k.thumbnail}`, webp: `${CDN}/${k.webp}`, responsive,
        dimensions: { width: meta.width, height: meta.height },
        color: '#' + [...px].map(v => v.toString(16).padStart(2, '0')).join(''),
        fileSize: buf.length, replaced: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }), replacedFrom,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(ARTWORKS, path.join(ROOT, `docs/data/artworks.before-replace-${stamp}.json`));
    data.lastUpdated = new Date().toISOString();
    fs.writeFileSync(ARTWORKS + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(ARTWORKS + '.tmp', ARTWORKS);
    await require('./publish').publish({ pages: [id] });
    console.log(`🎉 差し替え完了: ${id}`);
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });
