# japan-stock-screener（日本株スクリーナー）

TOPIX対象（東証プライム内国株式）を、EPS・ROEなどの財務指標でスクリーニングするWebアプリです。

## 機能
- 11の条件（ROE、ROA、営業利益率、EPS成長率、売上成長率、PER、PBR、配当利回り、配当性向、時価総額、負債資本倍率）を項目ごとにオン／オフでき、しきい値は数値入力とスライダーで自由に設定可能
- プリセット5種（おすすめ／高配当／割安／成長／財務堅実）、列ソート、銘柄名・コード検索、業種（JPX 33業種）絞り込み
- データは毎日1回自動更新（株価を取得してPER・PBR・配当利回り・時価総額を再計算、財務指標も再取得）

## データについて
- 出典: Yahoo Finance（株価は約20分遅延の無料データ）、銘柄一覧: JPX「東証上場銘柄一覧」
- 初期シード: 2026-11-28取得の実データ（server/src/seed.ts）
- 本アプリは投資助言を行うものではありません

## 構成
- client/: フロントエンド（React + TypeScript）
- server/: サーバーアクションとスキーマ（server/src/seed.ts に初期データ）
- drizzle/: DBマイグレーション

## GitHub Pages 版（静的版）

- `docs/` が静的版アプリです。Settings → Pages で「Deploy from a branch: main / /docs」を選ぶと https://aisakura3.github.io/japan-stock-screener/ で開けます（非公開リポジトリの Pages は GitHub の有料プランが必要です。無料プランの場合はリポジトリの公開が必要です）
- データは `docs/data/stocks.json`。GitHub Actions が自動更新します
  - 株価: 毎日 06:30 JST（`scripts/update_prices.py`、PER・PBR・配当利回り・時価総額も再計算）
  - 財務指標: 毎週日曜 07:00 JST（`scripts/update_fundamentals.py`）
