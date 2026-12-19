#!/usr/bin/env node
/**
 * RigGrid 公開フィード収集スクリプト（APIキー不要 / Node fetch + cheerio のみ）
 *
 * 対象はドスパラ（GALLERIA）とマウスコンピューター（NEXTGEAR / G TUNE）のみ。
 * パソコン工房は直接収集不可（全ページ403）のため対象外（手動クイック更新で補完）。
 *
 * 収集URL（1回あたり6リクエスト、間隔1.6秒、直列）:
 * - ドスパラ ゲーミングPC一覧 https://www.dospara.co.jp/gamepc?b10=51
 *   カード20件からノート（GPUに Laptop を含む / ディスプレイ欄あり）を除外。
 *   同定キーは商品URL内の MC コード。
 * - ドスパラ セール・キャンペーン一覧 https://www.dospara.co.jp/campaign-list
 *   「セール・キャンペーン情報」セクションのみ（セール名・終了日時）。
 * - マウス NEXTGEAR 人気ランキング https://www.mouse-jp.co.jp/store/e/eranknd/
 * - マウス G TUNE 一覧（価格が低い順）3ページ
 *   https://www.mouse-jp.co.jp/store/r/ra3020000_ssp/ （_p2 / _p3）
 *   ノート（GPUに Laptop を含む / 液晶パネル欄あり）を除外。同定キーは型番コード。
 *   検索エンドポイントは robots.txt で Disallow のため使わない。
 *
 * 価格は基本構成の税込価格（「～」付き表示の数値）。カスタマイズ差額・クーポン・
 * 送料（ドスパラは3,300円別途、マウスは送料無料表示）は含まない。
 *
 * 失敗時の扱い: 403/429/通信エラー、または抽出件数が閾値未満
 * （ドスパラ10件未満 / マウス合計10件未満）のソースはその回スキップし、
 * 前回データを維持する。両ソース失敗時も前回JSONを維持し、exit 0 で終わる。
 *
 * 冪等性: 候補JSONと既存JSONを updatedAt / sources[].fetchedAt を除いて比較し、
 * 差分がなければファイルを書き換えない。updatedAt は内容が変わったときだけ、
 * fetchedAt はそのソースの内容が変わったときだけ更新する（=最終変更時刻）。
 * lastSeen は日付粒度のため、同日内の再実行では差分が出ない。
 *
 * 保持ポリシー: 一覧から消えたモデルは lastSeen を保持したまま残し、
 * そのブランドの収集が成功している状態で30日以上見えなければ削除する。
 * 価格履歴は価格が変わったときだけ追記（同日内の再変更は同日エントリを置換）。
 *
 * 出力: public/data/public_rigs.json
 * { updatedAt, sources: [{brand, ok, count, fetchedAt}],
 *   sales: [{brand, name, endsAt, url}],
 *   models: [{id, brand, name, code, price, cpu, gpu, memory, storage,
 *             url, stock, history: [{date, price}], firstSeen, lastSeen}] }
 * memory / storage は GB 数値（1TB = 1024）。
 */
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'public_rigs.json');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0 Safari/537.36 RigGridFeed/1.0 (RigGrid-RealTimeFeed)';
const REQUEST_INTERVAL_MS = 1600;
const MIN_DOSPARA = 10;
const MIN_MOUSE = 10;
const PRUNE_AFTER_DAYS = 30;

const URLS = {
  dosparaList: 'https://www.dospara.co.jp/gamepc?b10=51',
  dosparaCampaign: 'https://www.dospara.co.jp/campaign-list',
  mouseRank: 'https://www.mouse-jp.co.jp/store/e/eranknd/',
  gtunePages: [
    'https://www.mouse-jp.co.jp/store/r/ra3020000_ssp/',
    'https://www.mouse-jp.co.jp/store/r/ra3020000_ssp_p2/',
    'https://www.mouse-jp.co.jp/store/r/ra3020000_ssp_p3/',
  ],
};

const log = (...a) => console.log('[fetch-rigs]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 日時（JST）
// ---------------------------------------------------------------------------
function todayJst() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
}
function nowJstIso() {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date()).reduce((o, x) => ((o[x.type] = x.value), o), {});
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+09:00`;
}
function daysBetween(fromYmd, toYmd) {
  const a = Date.UTC(+fromYmd.slice(0, 4), +fromYmd.slice(5, 7) - 1, +fromYmd.slice(8, 10));
  const b = Date.UTC(+toYmd.slice(0, 4), +toYmd.slice(5, 7) - 1, +toYmd.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

// ---------------------------------------------------------------------------
// テキスト正規化
// ---------------------------------------------------------------------------
function clean(str) {
  // 出力JSONに角括弧の注記記号を残さない（丸括弧化する）
  return String(str ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('\u3010', '（')
    .replaceAll('\u3011', '）');
}
function normalizeCpu(raw) {
  if (!raw) return null;
  let s = clean(raw)
    .replace(/AMD|インテル®?|Intel®?/gi, ' ')
    .replace(/[™®]/g, '')
    .replace(/プロセッサー?/g, ' ')
    .replace(/※.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // "Core i5 14400F" -> "Core i5-14400F"
  s = s.replace(/^(Core i[3579])\s+(\d)/, '$1-$2');
  return s || null;
}
function normalizeGpu(raw) {
  if (!raw) return null;
  const m = clean(raw).replace(/[™®]/g, '').match(/(RTX|GTX|RX)\s?(\d{3,4})(\s?(?:Ti|XTX|XT|SUPER))?/i);
  if (m) {
    const suffix = m[3] ? ' ' + m[3].trim().replace(/ti/i, 'Ti').replace(/super/i, 'SUPER') : '';
    return `${m[1].toUpperCase()} ${m[2]}${suffix}`;
  }
  const s = clean(raw)
    .replace(/NVIDIA®?|GeForce|AMD|Radeon™?/gi, ' ')
    .replace(/[™®]/g, '')
    .replace(/\(?\d+\s?GB\)?/g, ' ')
    .replace(/Laptop GPU/gi, ' ')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s || null;
}
function parseCapacityGb(raw) {
  if (!raw) return null;
  const m = clean(raw).match(/(\d+(?:\.\d+)?)\s*(TB|GB)/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return m[2].toUpperCase() === 'TB' ? Math.round(v * 1024) : Math.round(v);
}
function parsePrice(raw) {
  const m = String(raw ?? '').replace(/,/g, '').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

// ---------------------------------------------------------------------------
// fetch（直列・間隔あり。失敗は例外ではなく null）
// ---------------------------------------------------------------------------
let lastRequestAt = 0;
async function fetchPage(url) {
  const wait = lastRequestAt + REQUEST_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'ja' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      log(`fetch failed: ${res.status} ${url}`);
      return null;
    }
    return await res.text();
  } catch (e) {
    log(`fetch error: ${e.message} ${url}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// ドスパラ一覧
// ---------------------------------------------------------------------------
function parseDosparaList(html) {
  const $ = cheerio.load(html);
  const models = [];
  $('div.p-products-all-item-product').each((_, card) => {
    const $card = $(card);
    const nameLink = $card
      .find('a[href]')
      .filter((__, a) => /\/TC\d+\/MC\d+\.html$/.test($(a).attr('href') || '') && clean($(a).text()))
      .first();
    const href = nameLink.attr('href');
    if (!href) return;
    const code = href.match(/(MC\d+)\.html$/)[1];
    const name = clean(nameLink.text());
    const price = parsePrice($card.find('.p-products-all-item-product__number').first().text());
    if (!price) return;

    const spec = {};
    $card.find('th.p-products-all-item-product__spec__item').each((__, th) => {
      const key = clean($(th).text());
      const val = clean($(th).next('td').text());
      if (key) spec[key] = val;
    });
    // ノート除外: GPUに Laptop を含む / ディスプレイ欄あり
    if (/Laptop/i.test(spec['グラフィックス'] || '') || 'ディスプレイ' in spec) return;
    if (!spec['CPU'] || !spec['グラフィックス']) return;

    const stock = clean($card.find('[class*="__shipment"]').first().text()) || null;
    models.push({
      id: `dospara-${code}`,
      brand: 'GALLERIA',
      name,
      code,
      price,
      cpu: normalizeCpu(spec['CPU']),
      gpu: normalizeGpu(spec['グラフィックス']),
      memory: parseCapacityGb(spec['メモリ']),
      storage: parseCapacityGb(spec['ストレージ']),
      url: new URL(href, 'https://www.dospara.co.jp').href,
      stock,
    });
  });
  return models;
}

// ---------------------------------------------------------------------------
// ドスパラ セール・キャンペーン（「セール・キャンペーン情報」セクションのみ）
// ---------------------------------------------------------------------------
function parseDosparaCampaign(html) {
  const $ = cheerio.load(html);
  const heading = $('h2').filter((_, e) => clean($(e).text()) === 'セール・キャンペーン情報').first();
  if (!heading.length) return [];
  const section = heading.closest('section');
  const scope = section.length ? section : heading.parent();
  const sales = [];
  const seen = new Set();
  scope.find('a[href]').each((_, a) => {
    const text = clean($(a).text());
    const href = $(a).attr('href');
    if (!text || !href) return;
    // 最初に現れる年月日を終了日とみなす（時刻が続けばそれも使う）。
    // 「終了日未定」や日付なしは endsAt: null。
    const dm = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日(?:\([^)]*\))?\s*(\d{1,2}):(\d{2})/)
      || text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
    let name = text;
    let endsAt = null;
    if (dm) {
      name = clean(text.slice(0, dm.index));
      const pad = (n) => String(n).padStart(2, '0');
      const hh = dm[4] ? pad(dm[4]) : '23';
      const mm = dm[5] ? pad(dm[5]) : '59';
      endsAt = `${dm[1]}-${pad(dm[2])}-${pad(dm[3])}T${hh}:${mm}:00+09:00`;
    } else {
      name = clean(text.replace(/終了日未定\s*$/, ''));
    }
    if (!name) return;
    const url = new URL(href, 'https://www.dospara.co.jp').href;
    const key = `${name}|${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    sales.push({ brand: 'GALLERIA', name, endsAt, url });
  });
  return sales;
}

// ---------------------------------------------------------------------------
// マウス一覧カード（ランキング / G TUNE 共通）
// ---------------------------------------------------------------------------
function parseMouseList(html) {
  const $ = cheerio.load(html);
  const models = [];
  $('div')
    .filter((_, e) => /^block-goods-list-[A-Z0-9]+--item(\s|$)/.test($(e).attr('class') || ''))
    .each((_, card) => {
      const $card = $(card);
      const codeText = clean($card.find('span.item_code2').first().text());
      const code = (codeText.match(/\[([A-Z0-9]+)\]/) || [])[1];
      if (!code) return;
      const name = clean($card.find('p[class*="--item-name"]').first().text().replace(/\[[^\]]+\]/, ''));
      const brand = name.startsWith('G TUNE') ? 'G TUNE' : name.startsWith('NEXTGEAR') ? 'NEXTGEAR' : null;
      if (!brand) return;
      const price = parsePrice($card.find('span.goods-price-value').first().text());
      if (!price) return;
      const href = $card.find('a[class*="--item-a"]').first().attr('href')
        || $card.find('a[href*="/store/g/"]').first().attr('href');
      if (!href) return;

      const specs = $card
        .find('span[class*="--item-spec-item-text"]')
        .map((__, s) => clean($(s).text()))
        .get();
      // ノート除外: GPUに Laptop を含む / スペック欄に液晶パネルあり。
      // 新着カルーセル（4CS）はスペックがスラッシュ連結テキストのため
      // Laptop GPU はカード全文でも判定する（液晶ディスプレイ等の
      // コメント文は誤判定するので全文判定には使わない）。
      if (/Laptop GPU/i.test(clean($card.text()))) return;
      if (specs.some((s) => s.includes('液晶パネル'))) return;

      const cpuSpec = specs.find((s) => /Ryzen|Core/.test(s));
      const gpuSpec = specs.find((s) => /geforce|radeon/i.test(s));
      // CPU/GPUが読めないカードは採用しない（構造変更時は閾値割れで前回維持に倒す）
      if (!cpuSpec || !gpuSpec) return;
      const memSpec = specs.find((s) => s.includes('チャネル'));
      const stoSpec = specs.find((s) => /NVMe|SSD|HDD/.test(s) && /^\d+(?:\.\d+)?\s*(?:TB|GB)/i.test(s));
      const stock = $card.find('span.block-icon-item--fast-shipping').length
        ? '翌営業日出荷サービス対応'
        : null;
      models.push({
        id: `mouse-${code}`,
        brand,
        name,
        code,
        price,
        cpu: normalizeCpu(cpuSpec),
        gpu: normalizeGpu(gpuSpec),
        memory: parseCapacityGb(memSpec),
        storage: parseCapacityGb(stoSpec),
        url: new URL(href, 'https://www.mouse-jp.co.jp').href,
        stock,
      });
    });
  return models;
}

function dedupeModels(models) {
  const byId = new Map();
  const completeness = (m) => [m.cpu, m.gpu, m.memory, m.storage].filter((v) => v != null).length;
  for (const m of models) {
    const prev = byId.get(m.id);
    if (!prev || completeness(m) > completeness(prev)) byId.set(m.id, m);
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// マージ（履歴・firstSeen/lastSeen・30日保持）
// ---------------------------------------------------------------------------
const BRAND_ORDER = { GALLERIA: 0, NEXTGEAR: 1, 'G TUNE': 2 };
function sortModels(models) {
  return models.sort((a, b) =>
    (BRAND_ORDER[a.brand] - BRAND_ORDER[b.brand]) || a.price - b.price || a.id.localeCompare(b.id));
}
function sortSales(sales) {
  return sales.sort((a, b) => {
    if (a.endsAt && b.endsAt) return a.endsAt.localeCompare(b.endsAt) || a.name.localeCompare(b.name);
    if (a.endsAt) return -1;
    if (b.endsAt) return 1;
    return a.name.localeCompare(b.name);
  });
}

function mergeModels(prevModels, freshByBrand, brandFetchedOk, today) {
  // freshByBrand: { GALLERIA: [...]|null, NEXTGEAR: [...]|null, 'G TUNE': [...]|null }
  // null のブランドは今回収集できていないので前回分をそのまま残す。
  const prevById = new Map(prevModels.map((m) => [m.id, m]));
  const merged = [];
  const seenIds = new Set();

  for (const brand of Object.keys(BRAND_ORDER)) {
    const fresh = freshByBrand[brand];
    if (fresh === null) {
      for (const m of prevModels) if (m.brand === brand) merged.push(rebuildModel(m));
      continue;
    }
    for (const f of fresh) {
      seenIds.add(f.id);
      const prev = prevById.get(f.id);
      let history;
      if (!prev) {
        history = [{ date: today, price: f.price }];
      } else {
        history = prev.history.map((h) => ({ date: h.date, price: h.price }));
        const last = history[history.length - 1];
        if (!last || last.price !== f.price) {
          if (last && last.date === today) last.price = f.price; // 同日内の再変更は置換
          else history.push({ date: today, price: f.price });
        }
      }
      merged.push({
        ...f,
        history,
        firstSeen: prev ? prev.firstSeen : today,
        lastSeen: today,
      });
    }
    // 今回見えなかった既存モデル: lastSeen保持のまま残し、30日超で削除
    for (const m of prevModels) {
      if (m.brand !== brand || seenIds.has(m.id)) continue;
      if (brandFetchedOk[brand] && daysBetween(m.lastSeen, today) > PRUNE_AFTER_DAYS) {
        log(`prune ${m.id} (lastSeen ${m.lastSeen})`);
        continue;
      }
      merged.push(rebuildModel(m));
    }
  }
  return sortModels(merged);
}
function rebuildModel(m) {
  // 既存JSON由来のモデルを固定キー順で再構築する（差分比較の安定化）
  return {
    id: m.id, brand: m.brand, name: m.name, code: m.code, price: m.price,
    cpu: m.cpu ?? null, gpu: m.gpu ?? null, memory: m.memory ?? null,
    storage: m.storage ?? null, url: m.url, stock: m.stock ?? null,
    history: (m.history || []).map((h) => ({ date: h.date, price: h.price })),
    firstSeen: m.firstSeen, lastSeen: m.lastSeen,
  };
}

// ---------------------------------------------------------------------------
// メイン
// ---------------------------------------------------------------------------
async function loadPrev() {
  if (!existsSync(OUT_PATH)) return null;
  try {
    return JSON.parse(await readFile(OUT_PATH, 'utf8'));
  } catch (e) {
    log(`existing JSON unreadable, starting fresh: ${e.message}`);
    return null;
  }
}

async function main() {
  const startedAt = Date.now();
  const today = todayJst();
  const prev = await loadPrev();
  const prevModels = prev?.models ?? [];
  const prevSales = prev?.sales ?? [];
  const prevSources = new Map((prev?.sources ?? []).map((s) => [s.brand, s]));

  // --- ドスパラ ---
  const dosparaHtml = await fetchPage(URLS.dosparaList);
  const dosparaFresh = dosparaHtml ? dedupeModels(parseDosparaList(dosparaHtml)) : [];
  const dosparaOk = dosparaFresh.length >= MIN_DOSPARA;
  log(`dospara: ${dosparaFresh.length} desktop models (ok=${dosparaOk})`);

  let salesFresh = null;
  if (dosparaOk) {
    const campaignHtml = await fetchPage(URLS.dosparaCampaign);
    if (campaignHtml) {
      const parsed = parseDosparaCampaign(campaignHtml);
      if (parsed.length > 0) salesFresh = parsed;
      else log('dospara campaign: 0 sales parsed, keeping previous sales');
    }
  }

  // --- マウス ---
  const rankHtml = await fetchPage(URLS.mouseRank);
  const rankFresh = rankHtml ? parseMouseList(rankHtml) : [];
  const gtuneFreshAll = [];
  let gtunePagesOk = 0;
  for (const url of URLS.gtunePages) {
    const html = await fetchPage(url);
    if (html) {
      gtunePagesOk++;
      gtuneFreshAll.push(...parseMouseList(html));
    }
  }
  const mouseFresh = dedupeModels([...rankFresh, ...gtuneFreshAll]);
  const mouseOk = mouseFresh.length >= MIN_MOUSE;
  const nextgearFresh = mouseFresh.filter((m) => m.brand === 'NEXTGEAR');
  const gtuneFresh = mouseFresh.filter((m) => m.brand === 'G TUNE');
  log(`mouse: rank=${rankFresh.length} gtunePagesOk=${gtunePagesOk}/${URLS.gtunePages.length} ` +
      `NEXTGEAR=${nextgearFresh.length} G TUNE=${gtuneFresh.length} (ok=${mouseOk})`);

  // ブランド単位の鮮度: 収集できたブランドだけ差し替える。
  // NEXTGEAR はランキング、G TUNE は一覧3ページ全成功時のみ「見えた/見えない」を判定する。
  const rankOk = rankHtml !== null && rankFresh.length > 0;
  const gtuneOk = gtunePagesOk === URLS.gtunePages.length && gtuneFresh.length > 0;
  const freshByBrand = {
    GALLERIA: dosparaOk ? dosparaFresh : null,
    NEXTGEAR: mouseOk && rankOk ? nextgearFresh : null,
    'G TUNE': mouseOk && gtuneOk ? gtuneFresh : null,
  };
  const brandFetchedOk = {
    GALLERIA: dosparaOk,
    NEXTGEAR: mouseOk && rankOk,
    'G TUNE': mouseOk && gtuneOk,
  };

  const models = mergeModels(prevModels, freshByBrand, brandFetchedOk, today);

  // セール: 取得成功時は差し替え、失敗時は前回分。終了済みは常に落とす。
  const nowMs = Date.now();
  const sales = sortSales((salesFresh ?? prevSales)
    .map((s) => ({ brand: s.brand, name: s.name, endsAt: s.endsAt ?? null, url: s.url }))
    .filter((s) => !s.endsAt || Date.parse(s.endsAt) >= nowMs));

  const sources = [
    {
      brand: 'GALLERIA',
      ok: dosparaOk,
      count: dosparaOk ? dosparaFresh.length : (prevSources.get('GALLERIA')?.count ?? 0),
      fetchedAt: prevSources.get('GALLERIA')?.fetchedAt ?? null,
    },
    {
      brand: 'NEXTGEAR/G TUNE',
      ok: mouseOk,
      count: mouseOk ? mouseFresh.length : (prevSources.get('NEXTGEAR/G TUNE')?.count ?? 0),
      fetchedAt: prevSources.get('NEXTGEAR/G TUNE')?.fetchedAt ?? null,
    },
  ];

  const candidate = { updatedAt: prev?.updatedAt ?? null, sources, sales, models };

  // 冪等チェック: updatedAt / fetchedAt を除いて比較
  const stripVolatile = (obj) => JSON.stringify({
    ...obj,
    updatedAt: null,
    sources: obj.sources.map((s) => ({ ...s, fetchedAt: null })),
  });
  if (prev && stripVolatile(candidate) === stripVolatile(prev)) {
    log(`no changes; file untouched (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
    return;
  }

  // 内容が変わったソースだけ fetchedAt を更新する
  const nowIso = nowJstIso();
  const prevByBrand = (brand) => JSON.stringify(prevModels.filter((m) => m.brand === brand));
  const nextByBrand = (brand) => JSON.stringify(models.filter((m) => m.brand === brand));
  const dosparaChanged = !prev
    || prevByBrand('GALLERIA') !== nextByBrand('GALLERIA')
    || JSON.stringify(prevSales) !== JSON.stringify(sales)
    || (prevSources.get('GALLERIA')?.ok ?? null) !== dosparaOk;
  const mouseChanged = !prev
    || prevByBrand('NEXTGEAR') !== nextByBrand('NEXTGEAR')
    || prevByBrand('G TUNE') !== nextByBrand('G TUNE')
    || (prevSources.get('NEXTGEAR/G TUNE')?.ok ?? null) !== mouseOk;
  if (dosparaChanged) sources[0].fetchedAt = nowIso;
  if (mouseChanged) sources[1].fetchedAt = nowIso;
  candidate.updatedAt = nowIso;

  await mkdir(path.dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify(candidate, null, 2) + '\n', 'utf8');
  log(`wrote ${OUT_PATH}: models=${models.length} sales=${sales.length} ` +
      `(${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
}

main().catch((e) => {
  // 想定外エラーでも前回JSONを壊さず exit 0（次回実行で回復を試みる）
  console.error('[fetch-rigs] unexpected error, keeping previous JSON:', e);
  process.exit(0);
});
