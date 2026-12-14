#!/usr/bin/env node
// scripts/replace.js で差し替えた写真を、差し替える前の画像に戻す（作品の id・題・日付・並びはそのまま）。
//
//   node scripts/revert-replace.js <作品id> [--dry-run]
//
// replace.js は前の画像を S3 に残し、目録を書き換える前に docs/data/artworks.before-replace-<時刻>.json に控える。
// 作品に残る replacedFrom（前の原寸の URL）だけではサムネイル・WebP・幅ごとの画像の URL が分からないので、
// 控えの目録のうち「その作品の原寸が今と違う」いちばん新しいものから、画像まわりの欄をまるごと戻す。
// 二度差し替えていたら、戻るのは直前の1回分だけ（控えにある replaced / replacedFrom もそのまま戻る）。
// 目録は書き換える前に docs/data/artworks.before-revert-<時刻>.json に控える。S3 の画像は消さない。
//
// 試すときは ARTWORKS_PATH（目録）と BACKUP_DIR（控えの置き場）で写しを指せる。
// そのときは S3 に目録を置かない（publish は本物の目録を読むので）。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REAL_ARTWORKS = path.join(ROOT, 'docs/data/artworks.json');
const ARTWORKS = process.env.ARTWORKS_PATH ? path.resolve(process.env.ARTWORKS_PATH) : REAL_ARTWORKS;
const BACKUP_DIR = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.dirname(ARTWORKS);
const TRIAL = ARTWORKS !== REAL_ARTWORKS;
// 差し替えで変わる欄（replace.js が Object.assign で書くもの）
const IMAGE_FIELDS = ['original', 'thumbnail', 'webp', 'responsive', 'dimensions', 'color', 'fileSize', 'replaced', 'replacedFrom'];

const args = process.argv.slice(2).filter(a => a !== '--dry-run');
const dry = process.argv.includes('--dry-run');
const [id] = args;

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        throw new Error(`目録が読めません（${path.basename(file)}）: ${e.message}`);
    }
}

// 控えを新しい順に見て、その作品の原寸が今と違う最初のものを返す
function findPrevious(current) {
    if (!fs.existsSync(BACKUP_DIR)) throw new Error(`控えの置き場がありません: ${BACKUP_DIR}`);
    const files = fs.readdirSync(BACKUP_DIR)
        .filter(f => /^artworks\.before-replace-.+\.json$/.test(f))
        .sort().reverse();   // 名前の時刻は ISO 形式なので、文字列の並びがそのまま時刻の並び
    for (const f of files) {
        const data = readJson(path.join(BACKUP_DIR, f));
        const prev = (data.artworks || []).find(x => x.id === current.id);
        if (prev && prev.original && prev.original !== current.original) return { file: f, prev };
    }
    return null;
}

async function main() {
    if (!id) throw new Error('使い方: node scripts/revert-replace.js <作品id> [--dry-run]');
    const data = readJson(ARTWORKS);
    const a = (data.artworks || []).find(x => x.id === id);
    if (!a) throw new Error(`目録にその作品がありません: ${id}`);
    if (!a.replaced) throw new Error(`この写真は差し替えていません: ${id}`);
    const found = findPrevious(a);
    if (!found) throw new Error(`差し替える前の画像の記録が見つかりません: ${id}（控えの目録 artworks.before-replace-*.json に前の版がない）`);
    const { file, prev } = found;
    if (a.replacedFrom && prev.original !== a.replacedFrom) {
        // 控えの原寸と、作品に残した「前の原寸」が食い違うなら、どちらが正しいか分からないので止める
        throw new Error(`控え ${file} の原寸が replacedFrom と食い違っています（控え: ${prev.original} / replacedFrom: ${a.replacedFrom}）`);
    }
    const dim = d => d ? `${d.width}x${d.height}` : '?';
    console.log(`↩️ 元に戻す: ${id}（${a.replaced} に差し替え、${dim(a.dimensions)} → ${dim(prev.dimensions)}）`);
    console.log(`   控え: ${file}`);
    console.log(`   原寸: ${a.original} → ${prev.original}`);
    if (dry) { console.log('試し: 目録・S3 は触っていない'); return; }

    for (const k of IMAGE_FIELDS) {
        if (k in prev) a[k] = prev[k];
        else delete a[k];
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(ARTWORKS, path.join(BACKUP_DIR, `artworks.before-revert-${stamp}.json`));
    data.lastUpdated = new Date().toISOString();
    fs.writeFileSync(ARTWORKS + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(ARTWORKS + '.tmp', ARTWORKS);
    console.log('✅ 目録を戻した');
    if (TRIAL) {
        console.log('試しの目録なので、S3 には置いていない');
    } else {
        await require('./publish').publish({ pages: [id] });
    }
    console.log(`🎉 元に戻した: ${id}`);
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });
