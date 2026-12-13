# RepStream v2 マイルストーン計画書（Milestone Plan）

- **作成日**: 2026-12-13
- **ステータス**: Baseline Milestone Plan
- **親文書**: [v2_master_plan.md](file:///home/ubuntu/Rep-Stream/PLAN/v2_master_plan.md)

---

## 1. マイルストーン全体俯瞰

```mermaid
flowchart LR
    M0["M0: 作業環境構築<br/>(worktree / 依存整理)"]
    M1["M1: 接続層・DB 刷新<br/>(ws FSM / SQLite v2)"]
    M2["M2: 収集・数理刷新<br/>(5s TX / Dirty Scorer)"]
    M3["M3: API・UI 刷新<br/>(Server一本化 / 健全性)"]
    M4["M4: テスト・コンテナ化<br/>(異常系試験 / Docker)"]
    M5["M5: 48h 並走耐久検証<br/>(repstream-v2 実測)"]
    M6["M6: 本番切替・後片付け<br/>(Tunnel切替 / main統合)"]

    M0 --> M1 --> M2 --> M3 --> M4 --> M5 --> M6
```

| Milestone | 名称 | 主な成果物 | 依存 |
|---|---|---|---|
| **M0** | 開発基盤セットアップ | `v2` ブランチ、`git worktree` (`/home/ubuntu/Rep-Stream-v2`)、`repstream-v2` 用 Compose 定義、`ws` 導入・`dexie` 撤去準備 | なし |
| **M1** | リレー接続層・SQLite v2 基盤 | `server/relay/*`（FSM＋Ping＋ウォッチドッグ）、`server/db/sqliteRepository.ts`（新スキーマ・External FTS5・WAL TRUNCATE） | M0 |
| **M2** | 取り込み・スコアラー・バックフィル刷新 | `server/ingestor.ts`（5秒単一TX・LRU重複排除・物理上限）、`server/scorer*.ts`（単一スケジューラ・Dirtyフラグ・1窓1回UF・`med_reply_delay`）、`server/backfiller.ts` | M1 |
| **M3** | API・フロントエンド一本化 | `server/index.ts`（`/readyz`・`health` 3値・`503` 応答）、`src/`（ローカルモード撤去・健全性バナー・拡張 `SettingsView`・認証/投稿維持） | M2 |
| **M4** | 総合テスト＆コンテナビルド | 異常系シミュレーション自動テスト一式、全ユニット/統合テスト Pass、`repstream-v2` Docker イメージビルド＆ローカル疎通確認 | M3 |
| **M5** | 48 時間並走耐久検証（Go/No-Go ゲート） | `repstream-v2` 48 時間稼働レポート（Block I/O・WAL・CPU・メモリ・リレー復帰率・実機 UI/投稿確認） | M4 |
| **M6** | 本番切替＆v1 整理 | Cloudflare Tunnel 向き先切替（無停止）、安定監視、v1 停止・`v1-final` タグ作成・`v2` → `main` 統合・worktree 整理 | M5 |

---

## 2. マイルストーン別 詳細計画

### M0: 開発基盤セットアップ（現行環境との完全分離）
- **ゴール**: 現行 `Rep-Stream` (`main`, `repstream` コンテナ) に一切影響を与えずに v2 を開発・ビルド・起動できる独立環境を用意する。
- **タスク**:
  1. 現行 `main` から `v2` ブランチを作成し、`git worktree add ../Rep-Stream-v2 v2` で展開。
  2. `/home/ubuntu/Rep-Stream-v2` に独立した `docker-compose.override.yml`（`container_name: repstream-v2`, `tunnel-net` 参加、必要に応じ `127.0.0.1:3001:3000`）と空の `data/` を用意。
  3. `package.json` に `ws` / `@types/ws` を追加し、不要依存（`dexie`）の削除と `npm install`・型チェック基盤を確認。
  4. `config/relays.json` は現行と同じ 5 リレー構成を初期値として継承。
- **完了条件（Exit Criteria）**:
  - `/home/ubuntu/Rep-Stream-v2` で `npm run typecheck` / `npm test` が独立動作する。
  - 現行 `/home/ubuntu/Rep-Stream` の `git status` および `repstream` コンテナに変化がないこと。

---

### M1: リレー接続層（FSM）＆ SQLite v2 基盤の実装
- **ゴール**: 障害の根本原因だった「接続ゾンビ化」と「SQLite/FTS5 構造問題」を単体レベルで完全に潰す。
- **タスク**:
  1. `server/relay/relayConnection.ts` 実装:
     - `ws` ベースの FSM（`idle` / `connecting` / `open` / `backoff` / `closed`）
     - 世代番号 `connGen`、ハンドシェイク 10s タイムアウト、30s Ping / 15s Pong 監視
     - ジッター付き指数バックオフ（`2s..60s`）と 30s 安定後のリセット
     - 構造化 1 行ログ（状態遷移・エラー詳細）
  2. `server/relay/relayPool.ts` 実装:
     - 複数リレー管理、全状態ウォッチドッグ（`open` 無通信 / `connecting` 張り付き / `backoff` 超過）
     - 健全性集約 (`healthy` / `degraded` / `down`) および単発 `fetchOnce`
  3. `server/db/sqliteRepository.ts` 全面刷新:
     - `WITHOUT ROWID` 複合主キーの `edges` / `event_hashtags`
     - External-Content FTS5 (`content='events', content_rowid='rowid'`) と挿入・削除時の FTS 同期処理
     - `ingest_stats` への `duplicate_skipped` 追加
     - `upsertNormalizedBatch` 内での **変更リレー限定 `relay_cursors` 同一トランザクション更新**
     - `getStorageSummary()` の `is_backfill = 0` 分離（`streamEarliestTs`, `streamLatestTs`, `streamEvents`, `backfillEvents`, `dbMainMb`, `dbWalMb`）
     - `getAuthorGraphAggregates()` での `med_reply_delay` 用 SQL 集計追加
     - `pruneExpired()` 末尾の `wal_checkpoint(TRUNCATE)`（フォールバック `PASSIVE`）
- **完了条件（Exit Criteria）**:
  - モック WS サーバーを用いた異常系テスト（HTTP 502 / ハンドシェイク RST / 確立後 RST / Pong 無応答 / 無通信タイムアウト）で 100% 自動再接続・復帰をパス。
  - `SqliteEventRepository` の挿入・検索・prune 後に SQLite FTS5 `integrity-check` がエラー 0 で通ること。
  - `med_reply_delay` SQL 集計の単体テストが通ること。

---

### M2: 取り込みパイプライン・スコアラー・バックフィラー刷新
- **ゴール**: I/O 書き込み量と CPU 負荷を構造的に削減し、数理エンジンの全指標をサーバーで完全動作させる。
- **タスク**:
  1. `server/ingestor.ts` 刷新:
     - `RelayPool` 接続・統一ギャップ回収（`relay_cursors.newest_ts` 起点）
     - `id` / `pubkey` の `.toLowerCase()` 正規化、メモリ重複排除 LRU（150,000 件）
     - 物理上限（本文 8,192 文字超除外、ハッシュタグ 1 イベント 10 個上限）
     - `FLUSH_INTERVAL_MS = 5_000` / `FLUSH_BATCH_THRESHOLD = 1_000` の単一 TX フラッシュ
     - 選択的 FTS5 登録フラグ判定、`ingestSeq` 採番
  2. `src/core/fronts.ts` & `server/scorerCompute.ts` & `server/scorer.ts` & `server/scorerWorker.ts` 刷新:
     - 1 ウィンドウ 1 回 Union-Find で `all` / `jp` / `global` を同時出力する `extractFrontsForRegions()` 実装
     - `shortTimer` / `fullTimer` 二重タイマー廃止 → `setTimeout` 直列スケジューラ＋Dirty フラグ（`ingestSeq + backfillSeq` 未変化時は完全スキップ）
     - `replyDelaysByAuthor` を `computeAuthorMetricsFromAggregates()` へ接続し `med_reply_delay` と `bot_damp` を有効化
     - `windowDays` を `is_backfill = 0` の期間から算出、時間窓基準を実時刻 `nowSec` に統一
  3. `server/backfiller.ts` 刷新:
     - `RelayPool` 経由の単発照会、`backfillSeq` 採番
     - 利用可能リレー 0 本時の明示的エラー（`NoHealthyRelaysError` 等）送出
- **完了条件（Exit Criteria）**:
  - 同一入力に対して `extractFrontsForRegions()` が従来 `extractFronts()` × 3 と完全一致するスコア・順位を返し、実行時間が大幅短縮されること。
  - 新規イベント 0 件のティックで `ServerScorer` が Worker 起動・SQLite 書込みともに 0 回であることをテストで確認。
  - `author_metrics.med_reply_delay` が非 NULL で永続化されることをテストで確認。

---

### M3: HTTP API 整備＆フロントエンドのサーバー専用一本化
- **ゴール**: 二重実装（ローカルモード）を撤去してフロントエンドを軽量化し、運用状態が画面と API から正確に把握できるようにする。
- **タスク**:
  1. `server/index.ts` 更新:
     - `GET /healthz`（プロセス生存 200）、`GET /readyz`（`health === 'down'` 時 503）
     - `GET /api/status` の v2 スキーマ出力（`health`, `streamEvents`/`backfillEvents`, `streamAuthors`/`graphAuthors`, `dbMainMb`/`dbWalMb`, `relays` の `lastError`/`lastMessageAt`/`reconnectCount`）
     - `POST /api/fronts/:id/backfill` でリレー全停止時にクールダウン非消費で `503` を返却
  2. 不要ファイルの撤去:
     - `src/storage/db.ts`, `src/storage/snapshot.ts`, `src/worker/*`, `src/nostr/ingestor.ts` を削除
     - `src/auth/metadata.ts` が使う最小限のブラウザ用ワンショット WS ヘルパーを整理
  3. フロントエンド更新:
     - `src/api/serverClient.ts`: v2 `/api/status` 型定義、`503` バックフィルエラーの適切な日本語メッセージ化
     - `src/App.tsx`: `dataMode` 分岐撤去、サーバー専用化、`health === 'down'` 時の上部ステータスバナー追加、`streamAuthors` / `graphAuthors` の混同解消
     - `src/components/SettingsView.tsx`: ストリーム時間幅（14 日以内）・バックフィル親件数・DB 本体/WAL 内訳・リレー別の `lastError` / 最終受信経過時間 / 再接続回数を表示
     - `src/components/FrontBoard.tsx` / `ThreadReader.tsx` / `PostDock.tsx` / `AccountBar.tsx`: 既存 UX（検索・スレッド・グラフ・NIP-07/46・直接投稿）の動作整合性確認
- **完了条件（Exit Criteria）**:
  - `npm run typecheck && npm run typecheck:server && npm run build && npm run build:server` がすべて警告・エラーなく完了。
  - ローカル専用コードおよび `dexie` への参照がコードベースから完全に消えていること。

---

### M4: 総合テスト＆ `repstream-v2` コンテナ化
- **ゴール**: 自動テストを全パスさせ、Docker コンテナとして単体起動・疎通できる状態にする。
- **タスク**:
  1. `Dockerfile` 更新: Docker `HEALTHCHECK`（`/healthz` 30s 間隔）を追加し、マルチステージビルド確認。
  2. `docker-compose.yml` / `docker-compose.override.yml` 最終確認（`read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, `mem_limit: 1536m`, `container_name: repstream-v2`, `tunnel-net`）。
  3. 全自動テスト実行（`npm test`）＋ コンテナ起動後のスモークテスト：
     - `/healthz` = 200、`/readyz` = 200、`/api/status` で全 5 リレー `open`・`health === 'healthy'`
     - `/api/fronts`（`all` / `jp` / `global` / 検索 `q=...`）、`/api/fronts/:id`、`/api/authors?sort=rep` & `sort=delay` が正常応答
     - `docker logs repstream-v2` に適切な接続・稼働ログが出ていること
- **完了条件（Exit Criteria）**:
  - 全自動テスト Pass。
  - `repstream-v2` コンテナがエラーなく起動し、全エンドポイントのスモークテストをクリア。

---

### M5: 48 時間並走耐久検証（本番切替 Go/No-Go ゲート）
- **ゴール**: 実インターネット・本番リレー環境で 48 時間連続稼働させ、v1 の課題が定量的にすべて解消されたことを証明する。
- **タスク**:
  1. （任意）Cloudflare Tunnel に一時的な検証 URL（例: `v2.repstream.arle.cc` → `http://repstream-v2:3000`）を設定し、実機ブラウザから閲覧・検索・スレッド・グラフ・NIP-07/46 ログイン・テスト投稿・手動バックフィルを確認。
  2. 起動後 1 時間 / 24 時間 / 48 時間時点で以下の計測値を記録し、`REPORT/` に検証結果を残す：
     - リレー生存率および自動再接続ログ（切断が起きても自力復帰しているか）
     - `docker stats`（CPU % / Memory / **Block I/O Write**）
     - `data/repstream.db` および `data/repstream.db-wal` のファイルサイズ推移
     - `scorer.lastComputeMs`、`author_metrics.med_reply_delay` 非 NULL 件数、`streamEarliestTs` の時間幅
     - `events_fts` 整合性チェック
- **Go / No-Go 判定基準（全項目クリアで M6 へ進む）**:
  - [ ] 48 時間時点で有効 5 リレーが永久停止（ゾンビ化）していないこと
  - [ ] 48 時間累計の Docker Block I/O Write が **2 GB 以下**（v1 比で劇的削減）
  - [ ] `repstream.db-wal` が毎時 prune 後に **4 MB 以下** へ収まっていること
  - [ ] メモリ使用量が **512 MiB 以下** で安定（リーク傾向なし）
  - [ ] `med_reply_delay IS NOT NULL` の著者が存在し、ストリーム時間幅が `<= 14.0 日`
  - [ ] 検索・スレッド・認証・投稿の全ユーザー操作に異常なし

---

### M6: 本番切替（Blue/Green）＆ 後片付け
- **ゴール**: 無停止で本番トラフィックを v2 へ移行し、安定確認後にリポジトリと旧コンテナを綺麗に収束させる。
- **タスク**:
  1. **本番切替（Day 0）**:
     - Cloudflare Tunnel の `repstream.arle.cc` の転送先を `http://repstream:3000` → `http://repstream-v2:3000` へ変更。
     - 公開 URL からの動作・ログ・API 応答を確認（問題があれば即座に `http://repstream:3000` へ戻す）。
     - 一時検証 URL（`v2.repstream.arle.cc` 等）を削除。
  2. **安定監視（Day 1〜3）**:
     - 切替後 72 時間、リレー状態・I/O・エラーログを観察。
  3. **収束・後片付け（Day 3 以降）**:
     - v1 コンテナ（`repstream`）を停止（念のため旧 `data/repstream.db` は別名退避または削除判断）。
     - Git 上で旧 `main` に `v1-final` タグを付与 → `v2` ブランチを `main` にマージ・push。
     - 必要に応じ、コンテナ名・配置ディレクトリを正規位置へ統一（またはそのまま `repstream-v2` 運用を継続するか決定）。
- **完了条件（Exit Criteria）**:
  - `https://repstream.arle.cc` が v2 で 72 時間以上安定稼働し、v1 資産と Git ブランチが整理されていること。

---

## 3. リスクと対策マトリクス

| リスク | 影響 | 予防・対処方針 |
|---|---|---|
| **並走中の同一 IP リレー接続数増加** | 5 リレー × 2 コンテナ = 10 本。通常問題ないが、一部リレーで一時レート制限される可能性 | M5 の並走期間は 48 時間程度に絞り、切替後は速やかに v1 コンテナを停止する。 |
| **External-Content FTS5 の削除同期ミス** | prune 時に `events_fts` が破損 (`SQLITE_CORRUPT_VTAB`) する可能性 | M1 で `events` 削除と FTS `delete` コマンドを同一 TX に厳密にカプセル化し、`integrity-check` を自動テストへ組み込む。 |
| **選択的 FTS5 索引化による検索漏れ** | 孤立・片方向スパムを FTS5 から除外した際、意図せず正常な単発リプライが検索から漏れる可能性 | M1/M2 で「親が DB にある」または「2 著者以上のスレッド」等の条件を明確にし、実際の取得データで検索再現率を確認。必要なら全非孤立投稿を External-Content FTS5 に入れる方針へ容易に切替可能にしておく。 |
| **本番切替直後の予期せぬ UI / 認証不具合** | ユーザー閲覧・投稿が一時不能になる | Cloudflare 向き先変更による Blue/Green 方式のため、数秒で v1 へロールバック可能。事前に検証 URL で NIP-07/46 実機テストを完了させてから切り替える。 |
