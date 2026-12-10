# Data Plan

## Context provenance
- `日本株のスクリーニングをできるアプリを作りたい、EPS、ROE` / `リアルタイムでデータ取りたい、topcsも、入れたい`（ユーザーの当初依頼。EPS・ROE中心の条件スクリーニング＋TOPIX対象化＋データの最新化が目的）
- `数値を自分で選定、決定できるようにしたい`（ユーザー指示。全11条件をオン／オフ＋スライダー＋数値入力で自由に変更できる設計の根拠）
- `日次で十分`（ユーザー指示の要件変更。開くたびの株価取得と「株価を更新」ボタンは廃止し、株価・財務指標すべてを1日1回の自動更新に一本化）※後述の2026-12-07の指示で上書き
- `スクリーナが悪いね 使う直前にデータを取るよう改良して`（2026-12-07のユーザー指示。毎朝06:29の日次cron一括更新が使わない日も走り使用量を消費していたため廃止し、開いたときにその場で取得する方式へ変更。日次cron `stock-screener-daily-refresh` は削除）
- 引き継ぎ指定のシード: `/home/hatch/workspace/stock-screener/topix_seed.json`（TOPIX対象＝東証プライム内国株式、取得日2026-11-28、出典 Yahoo Finance、銘柄一覧はJPX東証上場銘柄一覧）。残り約420銘柄は後日追加予定のため、データ差し替え・追加が可能なDB構造にする
- 静的版（日経225・224銘柄）の画面要件を引き継ぐ: プリセット5種（おすすめ／高配当／割安／成長／財務堅実）、列ソート、検索、業種絞り込み、初期値セット（ROE 10%以上・EPS成長率0%超・PER 20倍以下・配当利回り2%以上をオン）

## Tested sources
### シードデータ topix_seed.json（実ファイル検証済み）
**Used by**: importSeed アクション（post_submit で本番DBへ投入）、画面の全表示
**Test command**: `python3 -c json.load + 集計`（workspace/stock-screener/ で実行）
**Sample output**: stocks=1,131件、failed=422件（未取得コード一覧。今回は投入対象外、将来追加可能に設計）。asOf=2026-11-28、universe=「TOPIX対象（東証プライム内国株式）」。業種は32種（JPX 33業種区分のうち取得済み銘柄に存在するもの）。フィールド: code, name, sector, price, marketCapOku, epsT, epsF, roe, roa, per, perF, pbr, divYield, payout, epsGrowth, revGrowth, opMargin, debtToEquity, bps, dps
**Processing**: null はそのまま保持（一部フィールドに欠損あり: epsF 160件、epsGrowth 145件、per 58件、roe 20件など）。画面では「−」表示、有効条件の対象フィールドが null の銘柄は絞り込みから除外。シードJSONはアーティファクト内に同梱し、importSeed が冪等に投入（既存行があれば上書きしない）

### Yahoo Finance spark エンドポイント（開いたときの株価更新）
**Used by**: refreshOnOpen アクション（画面を開いたとき／「データを更新」ボタンから起動。refreshDaily も同じ処理を共用）
**Test command**: `curl -s -A 'Mozilla/5.0' 'https://query2.finance.yahoo.com/v7/finance/spark?symbols=7203.T,6758.T,9984.T&range=1d&interval=1d'`、およびシード先頭20銘柄での実測
**Sample output**: 20銘柄リクエストで20件返却、各 meta に regularMarketPrice（例 7203.T=3384.0円）、regularMarketTime、chartPreviousClose を含む。21銘柄以上は `Bad Request: Number of symbols needs to be less than or equal to 20`
**Processing**: 全1,131銘柄を20銘柄ずつ57リクエストに分割し適度な並列度で取得。取得株価で price を更新し、PER=株価÷epsT、PBR=株価÷bps、配当利回り=dps÷株価×100、時価総額=株価×発行済株式数（シードの marketCapOku÷price から導出した株式数を保持）を再計算。取得失敗銘柄は前回値を保持し、更新メタに成功件数を記録

### Yahoo Finance chart エンドポイント（単一銘柄・疎通確認のみ）
**Test command**: `curl -s 'https://query2.finance.yahoo.com/v8/finance/chart/7203.T?interval=1d&range=1d'`
**Sample output**: meta.regularMarketPrice=3384.0 を返却（認証不要）。ただし複数シンボル指定は Not Found のため一括取得には使わない

## Agent-task sources
### 財務指標の再取得（EPS・ROE・成長率など）
**Delivered by**: refreshOnOpen アクション（財務データが前日以前のとき、1日1回まで）→ ctx.agent.spawnTask（再取得タスク）→ applyFinancials アクション（保存）
**Checked with**: 親側で実証済みの取得方式（Python yfinance で Yahoo Finance から銘柄別に取得し topix_seed.json を生成した実績。fetch_topix.py / retry_topix.py が workspace/stock-screener/ に存在）。quoteSummary API の crumb 方式は 401/429 で不安定だったため、エージェントタスク側で同じ yfinance 方式により全銘柄の財務指標を再収集し、applyFinancials でDBへ保存、財務データ取得日を更新する。エージェント再取得が失敗した回は既存の財務データを保持し、画面の「財務データ: 取得日」は古い日付のまま正直に表示される

## Long-term data behavior
- **Refresh policy**: 定期バッチは廃止（2026-12-07）。画面を開くと refreshOnOpen が走り、株価は前回取得から15分以上経過していれば spark 一括取得で全銘柄更新＋派生指標を再計算（「データを更新」ボタンは無条件に再取得）。財務指標は取得日が前日以前の場合に限り、開いたタイミングで1日1回までエージェント再取得→applyFinancials で差し替え。使わない日は一切取得が走らない
- **Growth**: stocks テーブルはユニバース固定（現在1,131行）。未取得422銘柄は将来シード追加で投入可能な構造（code 主キー、upsert 対応）。スナップショット履歴は持たず、meta テーブルに最終更新時刻のみ保持して有界に保つ
- **Ordering**: 既定は銘柄コード昇順。列ソートはクライアント側で全件に対して実施
- **Time semantics**: 株価は Yahoo Finance の市場時刻（Asia/Tokyo）基準で約20分遅延である旨を明記。「データ更新: 日時」は直近の株価取得の完了時刻（JST表示）、「財務データ: 取得日」はシード／再取得の asOf 日付を表示

## Rejected approaches
- **Tried**: Yahoo Finance v7 quote エンドポイント（query1/query2 とも）で一括取得
  **Why rejected**: `Unauthorized: User is unable to access this feature` を返し利用不可。spark エンドポイントで代替
- **Tried**: v7 finance/download CSV、chart の複数シンボル指定
  **Why rejected**: download は未ログインエラー、chart 複数指定は Not Found。いずれも一括取得に使えない
- **Tried**: quoteSummary API の crumb 認証方式で財務指標を直接取得（親側スクリプトのログで確認）
  **Why rejected**: HTTP 401（Invalid Crumb）と 429 が頻発し不安定。財務指標はエージェントタスク経由の yfinance 方式に寄せた
- **Tried**: ctx.tool.finance_ticker を全銘柄分呼ぶ
  **Why rejected**: 1コール1銘柄のため1,131コールは日次バッチとして過大。spark の20銘柄バッチ（57リクエスト）で代替
