# RigGrid-RealTimeFeed（RigGrid ゲーミングPC価格フィード自動収集）

RigGrid アプリの共通データ `public/data/public_rigs.json` を、**外部AI API・有料APIキー一切なし**で自動更新するリポジトリです。収集は GitHub Actions 上の Node.js（標準 `fetch` + `cheerio`）だけで完結します。**GitHub Secrets の登録は不要です。** アプリ側も PAT 等の設定は不要で、固定の raw URL からフィードを取得します。

収集対象は**ドスパラ（GALLERIA）とマウスコンピューター（NEXTGEAR / G TUNE）のデスクトップPCのみ**です。パソコン工房（LEVEL∞）は公式サイトが自動取得を遮断している（全ページ 403）ため対象外で、RigGrid 上の手動クイック更新で補完します。

## 出力フォーマット

```json
{
  "updatedAt": "2026-12-19T20:16:31+09:00",
  "sources": [
    { "brand": "GALLERIA", "ok": true, "count": 17, "fetchedAt": "2026-12-19T20:16:31+09:00" },
    { "brand": "NEXTGEAR/G TUNE", "ok": true, "count": 177, "fetchedAt": "2026-12-19T20:16:31+09:00" }
  ],
  "sales": [
    {
      "brand": "GALLERIA",
      "name": "GALLERIA WINTER CAMPAIGN",
      "endsAt": "2027-01-05T10:59:00+09:00",
      "url": "https://www.dospara.co.jp/gamepc/galleria-winter-camp-2026.html"
    }
  ],
  "models": [
    {
      "id": "dospara-MC20232",
      "brand": "GALLERIA",
      "name": "GALLERIA XGR7M-R55-GD Ryzen 7 5700X搭載",
      "code": "MC20232",
      "price": 199980,
      "cpu": "Ryzen 7 5700X",
      "gpu": "RTX 5050",
      "memory": 16,
      "storage": 500,
      "url": "https://www.dospara.co.jp/TC30/MC20232.html",
      "stock": "翌日出荷",
      "history": [{ "date": "2026-12-19", "price": 199980 }],
      "firstSeen": "2026-12-19",
      "lastSeen": "2026-12-19"
    }
  ]
}
```

- `id` は `dospara-MCxxxxx`（ドスパラの MC コード）または `mouse-型番コード`。同名モデルの構成違い・色違い・セット違いは別コードで並ぶため、同定は必ず `id` / `code` で行う
- `brand` は `GALLERIA` / `NEXTGEAR` / `G TUNE`
- `cpu` / `gpu` は表示用に正規化済み（例: `Ryzen 7 9700X`、`Core Ultra 7 270K Plus`、`RTX 5070 Ti`、`RX 9060 XT`）。VRAM容量や水冷表記は含まない
- `memory` / `storage` は GB 数値（1TB = 1024）
- `stock` は一覧の出荷表示（`翌日出荷` / `在庫なし` / `翌営業日出荷サービス対応`）。表示がない場合は `null`
- `history` は価格が変わったときだけ追記する価格履歴（同日内の再変更は同日エントリを置換）。買い時判定はこの履歴上の過去最安との比較を正とする
- `sales[].endsAt` はセール終了日時（JST）。時刻の記載がないものはその日の 23:59、「終了日未定」や日付なしは `null`。終了済みのセールは自動で落とす
- `models` はブランド順（GALLERIA → NEXTGEAR → G TUNE）→ 価格昇順

## 価格の意味（重要）

- `price` は**基本構成の税込価格**（一覧の「◯◯円 ～」表示の数値）
- **カスタマイズ差額・クーポン割引・ポイント還元は含まない**
- **送料は含まない。ドスパラは送料 3,300円が別途かかる**（マウスは一覧に送料無料表記あり）。実支払額との比較ではこの差を明記すること
- 通常価格・割引額は公式表示が不安定なため収集しない。値下げ判定は `history` の推移で行う

## 収集ソース（2026-12-19 実測）

1回あたり合計6リクエスト、直列・間隔1.6秒。User-Agent には `RigGridFeed` とリポジトリ名を明記しています。

| ソース | URL | 内容 |
|---|---|---|
| ドスパラ ゲーミングPC一覧 | https://www.dospara.co.jp/gamepc?b10=51 | カード20件。ノート（GPUに Laptop を含む / ディスプレイ欄あり）を除外し、デスクトップ約17件 |
| ドスパラ セール・キャンペーン一覧 | https://www.dospara.co.jp/campaign-list | 「セール・キャンペーン情報」セクションのセール名・終了日時（約15件） |
| マウス NEXTGEAR 人気ランキング | https://www.mouse-jp.co.jp/store/e/eranknd/ | NEXTGEAR デスクトップ約27件 |
| マウス G TUNE 一覧（価格が低い順） | https://www.mouse-jp.co.jp/store/r/ra3020000_ssp/ ほか `_p2` / `_p3` | 3ページ分。ノート（GPUに Laptop を含む / 液晶パネル欄あり）を除外し、G TUNE デスクトップ約150件 |

- マウスの検索エンドポイントは robots.txt で Disallow のため使わない
- マウスのセール名・終了日は一覧ページから取れないため、`sales` はドスパラ分のみ。個別モデルがどのセール対象かは判定しない

## 失敗時の扱い・冪等性・保持ポリシー

- **ソース単位で失敗を吸収する**: 403 / 429 / 通信エラー、または抽出件数が閾値未満（ドスパラ10件未満、マウス合計10件未満）のソースはその回スキップし、前回データを維持する。両ソース失敗時も前回JSONを維持し、スクリプトは exit 0 で終わる。`sources[].ok` に成否、`count` に今回抽出件数（失敗時は前回値）が入る
- **ブランド単位の鮮度判定**: NEXTGEAR はランキング取得成功時、G TUNE は一覧3ページ全成功時のみ差し替える。片方だけ失敗しても他方は更新される
- **冪等性**: 候補JSONと既存JSONを `updatedAt` / `sources[].fetchedAt` を除いて比較し、差分がなければファイルを書き換えない（= コミットも発生しない）。`updatedAt` は内容が変わったときだけ、`fetchedAt` はそのソースの内容が変わったときだけ更新する（最終変更時刻として読むこと）。`lastSeen` は日付粒度のため、同日内の再実行では差分が出ない。日付が変わると `lastSeen` 更新のため1日1回程度のコミットが発生する
- **保持ポリシー**: 一覧から消えたモデルは `lastSeen` を保持したまま残し、そのブランドの収集が成功している状態で30日以上見えなければ削除する。収集失敗が続く間は削除しない
- 価格履歴は無期限に保持する（1モデルあたり価格変更時のみ1エントリ）

## 既知の限界

- ドスパラは一覧1ページ目（20件、ノート除外後約17件）のみ。掲載順の変動でモデルが入れ替わる
- G TUNE は価格が低い順の3ページ目まで。高価格帯モデルはページ送りの変動で出入りしうる（消えたモデルは30日保持される）
- 同一モデルの構成違い・色違い・デバイスセット違いが別コードで多数並ぶ。表示側でのグルーピング推奨
- HTML構造変更で抽出が壊れた場合は閾値割れとして前回データを維持するが、復旧にはスクリプト修正が必要。`sources[].ok` が `false` のまま続いたら要確認
- 実測は開発環境からの取得。GitHub Actions の IP 帯で遮断される可能性は初回実行で要確認

## 初回セットアップ手順

1. GitHub に空の Public リポジトリ `RigGrid-RealTimeFeed` を作成する（README 等の初期ファイルは追加しない）
2. このフォルダの中身（`node_modules/` を除く）をリポジトリへ push する
   - `package.json` / `package-lock.json` / `scripts/fetch-rigs.mjs` / `.github/workflows/update-rigs.yml` / `public/data/public_rigs.json` / `README.md` / `.gitignore`
3. リポジトリの Actions タブでワークフローが有効になっていることを確認し、「Update RigGrid rigs」を手動実行（workflow_dispatch）して成功と `public_rigs.json` の更新を確認する
4. 以後は cron で JST 08:00 / 12:00 / 20:00（UTC 23:00 / 03:00 / 11:00）に自動実行され、変更があったときだけ `github-actions[bot]` がコミットする
5. アプリ側は raw URL `https://raw.githubusercontent.com/<ユーザー名>/RigGrid-RealTimeFeed/main/public/data/public_rigs.json` を取得する

ローカル実行は `npm ci && node scripts/fetch-rigs.mjs`（Node 20 以上）。
