// 終わった Vimeo ライブ配信の URL を、録画（アーカイブ）動画の URL に差し替えるスクリプト。
// GitHub Actions から 1 日 3 回実行される。環境変数 VIMEO_TOKEN が必要。
//
// 使い方:
//   node scripts/update-archives.mjs            終わった回を差し替える
//   node scripts/update-archives.mjs --dry-run  差し替えずに結果だけ表示
//   node scripts/update-archives.mjs --check    まだ終わっていない回も含めて、見つかる録画を表示（書き換えなし）
//
// 録画の探し方（上から順に試す）:
//   1. ライブイベントに紐づく録画（/me/live_events/{id}/videos）
//   2. ライブラリの動画のうち、タイトルが「11/25 首肩ストレッチ」のように同じ日付で始まるもの
//      （チームのライブラリなどで 1 が 404 になる場合の予備）
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = new URL('../index.html', import.meta.url);
const CHECK = process.argv.includes('--check');
const DRY = CHECK || process.argv.includes('--dry-run');
const TOKEN = process.env.VIMEO_TOKEN;
const WAIT_MIN = 120; // 配信開始から何分たったら差し替えを試すか

let html = readFileSync(FILE, 'utf8');

// カレンダーの年月を index.html の new Date(YYYY,M,1) から読む
const ym = html.match(/first\s*=\s*new Date\((\d{4}),\s*(\d{1,2}),\s*1\)/);
if (!ym) { console.error('カレンダーの年月が見つかりません'); process.exit(1); }
const year = Number(ym[1]), month = Number(ym[2]); // month は 0 始まり

// 日本時間で「配信開始時刻」を作る
const jst = (d, hh, mm) => new Date(Date.UTC(year, month, d, hh - 9, mm));

const re = /\{d:(\d+),time:"(\d{1,2}):(\d{2})",name:"([^"]*)"[^\n]*?url:"(https:\/\/vimeo\.com\/event\/(\d+)\/embed\/[0-9a-f]+)"[^\n]*/g;
const targets = [];
for (const m of html.matchAll(re)) {
  const [line, d, hh, mm, name, url, eventId] = m;
  if (/off:true/.test(line)) continue; // 休講は対象外
  const start = jst(Number(d), Number(hh), Number(mm));
  if (!CHECK && Date.now() < start.getTime() + WAIT_MIN * 60000) continue; // まだ終わっていない
  targets.push({ d: Number(d), name, url, eventId, start });
}

const label = t => `${month + 1}/${t.d} ${t.name}`;
if (!targets.length) { console.log('差し替える回はありません'); process.exit(0); }
console.log('対象:', targets.map(label).join(', '));
if (!TOKEN) {
  console.error('::error::VIMEO_TOKEN が設定されていません');
  process.exit(1);
}

async function api(path) {
  const r = await fetch('https://api.vimeo.com' + path, {
    headers: { Authorization: `bearer ${TOKEN}`, Accept: 'application/vnd.vimeo.*+json;version=3.4' },
  });
  if (!r.ok) {
    const err = new Error(`${path.split('?')[0]} -> HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// トークンが誰のものかを表示（トラブル時の手がかり）
try {
  const me = await api('/me?fields=name,uri');
  console.log(`Vimeo アカウント: ${me.name} (${me.uri})`);
} catch (e) {
  console.error(`::error::トークンでログインできません: ${e.message}`);
  process.exit(1);
}

const usable = v => v.link && (!v.status || v.status === 'available') && (v.duration ?? 1) > 0;
const norm = s => (s || '').normalize('NFKC').replace(/\s+/g, '');

// 1. ライブイベントに紐づく録画
async function fromLiveEvent(t) {
  try {
    const res = await api(`/me/live_events/${t.eventId}/videos?per_page=10&fields=name,link,status,created_time,duration`);
    const vids = (res.data || []).filter(usable).sort((a, b) => new Date(b.created_time) - new Date(a.created_time));
    return vids[0] || null;
  } catch (e) {
    console.log(`  ${label(t)}: ライブイベントから取得できず（${e.message}）→ タイトルで探します`);
    return null;
  }
}

// 2. ライブラリの動画をタイトルの日付で探す（最近の動画を一度だけ取得）
let libraryCache;
async function library() {
  if (libraryCache) return libraryCache;
  const all = [];
  let path = '/me/videos?per_page=100&sort=date&direction=desc&fields=name,link,status,created_time,duration';
  for (let page = 0; path && page < 3; page++) {
    const res = await api(path);
    all.push(...(res.data || []));
    path = res.paging?.next || null;
  }
  console.log(`ライブラリの動画 ${all.length} 本を確認しました`);
  if (CHECK) console.log('  最近の動画: ' + all.slice(0, 5).map(v => v.name).join(' / '));
  return (libraryCache = all);
}

async function fromTitle(t) {
  const datePrefix = new RegExp(`^${month + 1}\\s*/\\s*${t.d}(?!\\d)`);
  const notBefore = t.start.getTime() - 6 * 3600000; // 配信より前にできた同名動画は除外
  const cands = (await library()).filter(v =>
    usable(v) && datePrefix.test(norm(v.name)) && new Date(v.created_time).getTime() >= notBefore);
  if (!cands.length) return null;
  // 同じ日に複数あれば、クラス名が含まれるものを優先
  const key = norm(t.name).replace(/ヨガ$/, '');
  return cands.find(v => norm(v.name).includes(key)) || cands[0];
}

let changed = 0;
const problems = [];
for (const t of targets) {
  try {
    const v = (await fromLiveEvent(t)) || (await fromTitle(t));
    if (!v) {
      const msg = `${label(t)}: 録画がまだ見つかりません`;
      console.log(msg);
      // 配信から 1 日たっても見つからなければ要確認として知らせる
      if (!CHECK && Date.now() > t.start.getTime() + 24 * 3600000) problems.push(msg);
      continue;
    }
    console.log(`${label(t)}: 「${v.name}」 ${v.link}`);
    if (!CHECK) { html = html.replace(t.url, v.link); changed++; }
  } catch (e) {
    const msg = `${label(t)}: 取得に失敗しました: ${e.message}`;
    console.error(msg);
    problems.push(msg);
  }
}

if (changed && !DRY) {
  const now = new Date(Date.now() + 9 * 3600000);
  html = html.replace(/アーカイブ（(Vimeoは)?\d+\/\d+ 時点）/, `アーカイブ（$1${now.getUTCMonth() + 1}/${now.getUTCDate()} 時点）`);
  writeFileSync(FILE, html);
}
console.log(`${changed} 件を差し替えました${DRY ? '（確認のみ）' : ''}`);

// 失敗があれば Actions を赤くして気づけるようにする（差し替えた分は次のステップで反映される）
if (problems.length) {
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(1);
}
