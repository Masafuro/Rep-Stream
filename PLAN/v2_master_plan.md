# RepStream v2 基本開発計画書（Master Plan）

- **作成日**: 2026-12-13
- **ステータス**: Approved Direction / Baseline Plan
- **対象リポジトリ**: `/home/ubuntu/Rep-Stream`（開発作業ディレクトリ: `/home/ubuntu/Rep-Stream-v2`, ブランチ: `v2`）
- **関連文書**:
  - 現状調査レポート: [2026-12-13_incident_and_health_audit.md](file:///home/ubuntu/Rep-Stream/REPORT/2026-12-13_incident_and_health_audit.md)
  - 構想書: [v2_architecture_concept.md](file:///home/ubuntu/Rep-Stream/PLAN/v2_architecture_concept.md)
  - マイルストーン計画書: [v2_milestone_plan.md](file:///home/ubuntu/Rep-Stream/PLAN/v2_milestone_plan.md)

---

## 1. 計画の目的と確定方針

### 1.1 目的
v1 運用調査で確認された構造的課題（Node 22 `WebSocket` によるリレー永久停止、SSD 書き込み増幅 29.4 GB/4.6日、DB/FTS5 肥大化、スコアラー空回り・`med_reply_delay` 欠落、サイレント障害、概念モデル不統一）を根本から解消し、**「シンプルで壊れにくく、14 日間フル稼働しても破綻しない常駐サーバー型 RepStream」** を構築する。

### 1.2 確定した設計方針
| 決定項目 | 確定内容 |
|---|---|
| **開発・移行方式（案 A）** | 同一リポジトリの `v2` ブランチを `git worktree` で `/home/ubuntu/Rep-Stream-v2` に別展開。別コンテナ (`repstream-v2`)・別 DB で並走検証後、アドレス差し替え（Blue/Green）で本番移行する。 |
| **実行モデル** | ブラウザ単体（ローカル IndexedDB / Dexie / ブラウザ常駐収集 / ブラウザ Math Worker）を廃止し、**Read-Only 常駐サーバー＋軽量 Web UI（NIP-07/46 署名・直接投稿は維持）** に一本化。 |
| **リレー接続基盤** | サーバー側に `ws` パッケージを採用し、永久 `error` 状態のない有限状態機械（FSM）＋全状態ウォッチドッグ＋構造化ログで管理。 |
| **ストレージ防御（案 1）** | ランキング層ではブラックリスト不使用を維持。取り込み層には物理上限（本文サイズ・タグ数）とメモリ重複排除を導入し、FTS5 は External-Content (`content='events'`) ＋選択的索引化で容量と書き込みを抑える。 |
| **DB 移行** | 14 日ローリングインデックスの性質を活かし、v2 は新規 DB でクリーンスタート（初期ブートストラップ＋並走期間で自然蓄積）。 |

---

## 2. 開発・並走・本番切替インフラ構成

### 2.1 ディレクトリおよびコンテナ分離
```text
/home/ubuntu/Rep-Stream/            # 現行 v1 (branch: main, container: repstream, DB: ./data/repstream.db)
/home/ubuntu/Rep-Stream-v2/         # 新規 v2 (git worktree, branch: v2, container: repstream-v2, DB: ./data/repstream.db)
```

- **ネットワーク**: 両コンテナとも既存の Docker 外部ネットワーク `tunnel-net` に接続し、ホスト側ポート公開は不要（ローカルデバッグ時のみ `127.0.0.1:3001:3000` を override で付与可能）。
- **本番無影響**: `Rep-Stream-v2` 側でのビルド・起動・DB 削除・再起動は現行 `repstream` コンテナに一切影響しない。

### 2.2 Blue/Green 切替とロールバック手順
1. **並走検証**: Cloudflare Tunnel に検証用ホスト（例: `v2.repstream.arle.cc` → `http://repstream-v2:3000`）を追加し、実機・ブラウザ拡張（NIP-07/46）含め 24〜48 時間連続検証する。
2. **無停止切替**: Cloudflare Tunnel の `repstream.arle.cc` の向き先を `http://repstream:3000` → `http://repstream-v2:3000` へ変更。
3. **即時ロールバック条件**: 切替後にエラー率上昇・画面不具合・メモリ異常等が発生した場合は、Cloudflare 側の向き先を `http://repstream:3000` へ戻すだけで数秒で v1 に復帰可能。
4. **移行完了後の整理**: 切替後 3〜7 日の安定稼働を確認後、v1 コンテナを停止・退避、Git に `v1-final` タグを打って `v2` を `main` にマージし、`worktree` を整理する。

---

## 3. モジュール構成（リファクタリング・整理方針）

### 3.1 維持・流用する資産
- **数理コアロジック**: `src/core/pagerank.ts`, `src/core/fronts.ts`（1 窓 1 回 Union-Find へ最適化）, `src/core/references.ts`, `src/core/sanitize.ts`, `src/core/search.ts`, `src/core/types.ts`
- **認証＆クライアント直接投稿**: `src/auth/*`（NIP-07 / NIP-46 / NIP-65）, `src/nostr/publisher.ts`, `src/components/AccountBar.tsx`, `src/components/LoginView.tsx`, `src/components/PostDock.tsx`
- **基本 UI**: `src/components/SearchHome.tsx`, `src/components/SerpHeader.tsx`, `src/components/FrontBoard.tsx`, `src/components/ThreadReader.tsx`, `src/components/RepStreamLogo.tsx`, `src/App.css`, `src/utils/format.ts`

### 3.2 新規設計・全面刷新するモジュール
- `server/relay/relayConnection.ts` & `relayPool.ts`: `ws` ベースの FSM・Ping/Pong・世代番号 `connGen`・全状態ウォッチドッグ・単発 `fetchOnce`
- `server/db/sqliteRepository.ts`: 新スキーマ（複合主キー・External-Content FTS5・ストリーム/バックフィル分離集計・`med_reply_delay` SQL 集計・`TRUNCATE` チェックポイント）
- `server/ingestor.ts`: メモリ重複排除 LRU・物理サイズ/タグ上限・5 秒/1000 件単一 TX フラッシュ・変更リレー限定カーソル更新・`ingestSeq` 採番
- `server/scorer.ts` & `server/scorerCompute.ts` & `server/scorerWorker.ts`: Dirty フラグ付き単一直列スケジューラ・1 窓 1 回 Union-Find・`med_reply_delay` 反映・実時刻基準
- `server/backfiller.ts` & `server/index.ts`: `health` 3 値モデル・`/readyz`・リレー全停止時 `503`・構造化ログ
- `src/App.tsx` & `src/components/SettingsView.tsx` & `src/api/serverClient.ts`: サーバー専用化・健全性バナー・詳細ステータス表示

### 3.3 廃止・削除するモジュールと依存
- **削除ファイル**: `src/storage/db.ts`, `src/storage/snapshot.ts`, `src/worker/math.worker.ts`, `src/worker/mathClient.ts`, `src/nostr/ingestor.ts`
- **削除依存**: `dexie`（`src/nostr/relayClient.ts` は `src/auth/metadata.ts` 専用の最小ブラウザ用ワンショット取得関数へ縮小または統合）
- **追加依存**: `ws`, `@types/ws`

---

## 4. SQLite v2 スキーマ・ストレージ設計

### 4.1 主要な改善点
1. **複合主キー化によるサイズ削減**: `edges` / `event_hashtags` から 134 バイト長の文字列連結 `key` カラムを廃止し、自然な複合主キーを採用。
2. **External-Content FTS5**: `content='events', content_rowid='rowid'` により本文データの二重保存を廃止。
3. **選択的 FTS5 索引化（案 1）**: `events` / `edges` への数理入力は全件無加工で保持しつつ、FTS5 全文検索への登録は「2 著者以上が絡む参照（または既知親を持つ参照・`Rep > 0` 著者）」を基本とし、片方向使い捨てスパムによる trigram 肥大を防ぐ（検索品質と容量のバランスをテストで検証）。
4. **WAL 管理**: 毎時間の `prune` 時に `PRAGMA wal_checkpoint(TRUNCATE)` を試行（ロック中なら `PASSIVE`）。

### 4.2 DDL 骨子
```sql
CREATE TABLE IF NOT EXISTS events (
  id           TEXT PRIMARY KEY,
  pubkey       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  content      TEXT NOT NULL,
  clean_len    INTEGER NOT NULL,
  lang         TEXT NOT NULL,
  is_isolated  INTEGER NOT NULL,
  has_reply    INTEGER NOT NULL,
  has_quote    INTEGER NOT NULL,
  relays       TEXT NOT NULL,
  is_backfill  INTEGER NOT NULL DEFAULT 0,
  ingested_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_created      ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_stream_ts    ON events(is_backfill, created_at);
CREATE INDEX IF NOT EXISTS idx_events_pubkey       ON events(pubkey, created_at);

CREATE TABLE IF NOT EXISTS edges (
  src_event_id TEXT NOT NULL,
  dst_event_id TEXT NOT NULL,
  src_pubkey   TEXT NOT NULL,
  dst_pubkey   TEXT,
  edge_type    TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (src_event_id, dst_event_id, edge_type)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_edges_created ON edges(created_at);
CREATE INDEX IF NOT EXISTS idx_edges_dst     ON edges(dst_event_id);
CREATE INDEX IF NOT EXISTS idx_edges_authors ON edges(src_pubkey, dst_pubkey, created_at);

CREATE TABLE IF NOT EXISTS event_hashtags (
  event_id   TEXT NOT NULL,
  tag        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, tag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_hashtags_tag     ON event_hashtags(tag, created_at);
CREATE INDEX IF NOT EXISTS idx_hashtags_created ON event_hashtags(created_at);

-- External-Content FTS5 (content を二重保存しない)
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  content,
  content='events',
  content_rowid='rowid',
  tokenize='trigram'
);

-- profiles, author_metrics, ingest_stats, relay_cursors, missing_cache は現行構造を継承
-- （ingest_stats には duplicate_skipped カラムを追加してユニーク受信数と重複数を明確分離）
```

> **FTS5 の更新・削除整合性について**: External-Content FTS5 では削除時に `INSERT INTO events_fts(events_fts, rowid, content) VALUES('delete', old_rowid, old_content)` が必須となる。`SqliteEventRepository` 内の単一トランザクションで `events` の `INSERT` / `DELETE` と必ず対にして管理し、不整合を防ぐ単体テストを必須化する。

---

## 5. 各サブシステム詳細仕様

### 5.1 サーバーリレー接続層（`RelayConnection` / `RelayPool`）
- **状態**: `'idle' | 'connecting' | 'open' | 'backoff' | 'closed'`（永久 `'error'` 状態は廃止し、`lastError: string | null` と `consecutiveErrors: number` で障害情報を保持）。
- **タイムアウトと死活監視**:
  - ハンドシェイクタイムアウト: `10,000 ms`（`ws` の `handshakeTimeout` + タイマー二重防御）
  - Ping / Pong: `open` 中、30 秒間隔で WebSocket `ping()` を送信し、15 秒以内に `pong` または何らかのフレーム受信がなければ切断→再接続。
  - アプリ層無通信ウォッチドッグ: Global `5 分` / JP `15 分`、`connecting` 張り付き `30 秒`、`backoff` 予定超過 `30 秒` を 60 秒ごとに一括監視。
- **バックオフ**: `2s → 4s → 8s → 16s → 32s → 60s`（±20% ジッター）。接続成功後 30 秒以上安定維持で `2s` にリセット（即時切断ループを防止）。
- **ログ仕様**: `[relay] <label> state=<prev>-><next> reason=<msg> backoffMs=<ms>` の 1 行形式で状態変化時のみ出力。

### 5.2 取り込みパイプライン（`ServerIngestor`）
- **正規化**: `ev.id = ev.id.toLowerCase()`, `ev.pubkey = ev.pubkey.toLowerCase()`。
- **重複排除 LRU**: 最大 `150,000` 件の `seenEventIds` Set/Map。既知 ID は `duplicate_skipped` のみ加算し DB 書込をスキップ。
- **物理上限**:
  - `content` 長上限: `8,192` 文字（超過イベントは `oversized_dropped` として破棄、または 8,192 文字へ切り詰め — 実装時はプロトコル衛生として `isOversizedPayload` 破棄が最もクリーン）。
  - ハッシュタグ上限: 1 イベント最大 `10` 個（重複除く先頭 10 個）。
- **バッチフラッシュ**: `FLUSH_INTERVAL_MS = 5_000` / `FLUSH_BATCH_THRESHOLD = 1_000`。
  - `txUpsertBatch` の**単一トランザクション内**で、イベント・エッジ・タグ・統計・**dirty なリレーのカーソルのみ**を一括コミット。
  - コミットで `newEvents > 0 || newEdges > 0` の場合のみ `ingestSeq += 1` をインクリメント。

### 5.3 スコアラー（`ServerScorer` / `scorerCompute`）
- **単一直列スケジューラ**:
  - `setTimeout` チェーンで `120,000 ms`（2 分）ごとに tick。
  - `lastComputedSeq === ingestSeq + backfillSeq` なら **完全スキップ（CPU 0% / SQLite 書込 0）**。
  - 変化がある場合:
    - `short`（`24h`, `72h`）を実行。
    - 前回 `full` から `10 分` 以上経過（または初回）なら `full`（PageRank + `med_reply_delay` + `24h`, `72h`, `7d`, `14d`）を実行。
- **1 ウィンドウ 1 回 Union-Find**:
  - `extractFrontsForRegions(events, edges, authorMetrics, { window, regions: ['all', 'jp', 'global'], ... })` を新設。
  - 同一時間窓内の `collapseEventPairEdges` と `UnionFind`・連結成分分割・幾何特徴量（`bidirPairs`, `nonHubPairs`, `maxAltDepth` 等）を 1 回だけ算出し、リージョン別に `sub_threshold` 依存の `S_discourse` とフィルタのみ分岐して 3 ランキングを出力する。
- **`med_reply_delay` SQL 集計**:
  ```sql
  SELECT e.src_pubkey AS pubkey, (e.created_at - dst.created_at) AS delay_sec
  FROM edges e
  JOIN events dst ON e.dst_event_id = dst.id
  WHERE e.edge_type IN ('reply', 'root')
    AND e.src_pubkey != dst.pubkey
    AND (e.created_at - dst.created_at) BETWEEN 0 AND 604800
  ```
  著者ごとの中央値を算出して `author_metrics.med_reply_delay` へ格納。
- **`windowDays` 算出**: `is_backfill = 0` の `MIN(created_at)`〜`MAX(created_at)` から算出（常に `1..14` の実態値）。
- **時間窓基準時刻**: 原則 `nowSec` を使用。

### 5.4 バックフィラー & HTTP API & ヘルスチェック
- **健全性ステータス (`health`)**:
  - `healthy`: 有効リレーの過半数が `open` かつ直近 30 分以内に 1 件以上受信（起動直後 5 分間は猶予）
  - `degraded`: 1 本以上 `open` だが一部リレーが切断/バックオフ中、または直近 30 分無受信
  - `down`: `open` リレーが 0 本
- **エンドポイント**:
  - `GET /healthz`: プロセス生存確認（常に `200 ok`）
  - `GET /readyz`: 収集健全性確認（`health === 'down'` なら `503`、それ以外は `200`）
  - `GET /api/status`: `health`, `storage`（`streamEvents`, `backfillEvents`, `streamAuthors`, `streamEarliestTs`, `streamLatestTs`, `dbMainMb`, `dbWalMb`）, `scorer`（`graphAuthors`, `lastComputeMs`, `skippedIdleTicks`）, `relays`（`state`, `lastError`, `lastMessageAt`, `consecutiveErrors`, `reconnectCount`）を返却。
  - `POST /api/fronts/:id/backfill`: `open` リレー 0 本のときはクールダウンを消費せず **`503`** を返す。
- **Docker `HEALTHCHECK`**: `wget` または `node` ワンライナーで `/healthz` を 30 秒間隔チェック。

### 5.5 フロントエンド（React + Vite）
- `dataMode` 分岐を廃止し、常にサーバー API モードとして起動（API 障害時は明示的なエラー＆再試行画面を表示）。
- `health === 'down'` の場合、ホーム・検索結果画面上部に控えめなステータスバナーを表示。
- `SettingsView` に以下を表示：
  - ストリーム時間幅（14 日以内）とバックフィル親件数の分離表示
  - DB 内訳（本体 MB + WAL MB）
  - リレーごとの状態・累計受信数・最終受信経過時間・直近エラー内容
  - サーバー稼働時間・直近スコア計算時間
- `AccountBar` / `LoginView` / `PostDock` / `ThreadReader` の機能と操作感はそのまま維持。

---

## 6. 定量目標（非機能要件・受入基準）

| 項目 | 目標値（受入基準） |
|---|---|
| **異常復帰性** | ハンドシェイク 502 / TCP RST / 接続拒否 / 無通信のすべてで 60 秒以内に再接続試行へ遷移し、リレー復旧後に自動復帰すること |
| **ディスク書込量** | 48 時間並走テスト時の Docker Block I/O Write が **2 GB 以下**（v1 換算約 12 GB 相当の 1/6 以下、無受信アイドル時は **0 B/min**） |
| **WAL サイズ** | 毎時 prune 後に `repstream.db-wal` が **4 MB 以下** に収まること |
| **スコアラー負荷** | 7〜10 万件規模で `full` 計算が **5 秒以内**、アイドル時 CPU 使用率 **0.1% 未満** |
| **メモリ使用量** | コンテナメモリ上限 `1536m` に対し、通常稼働時 **512 MiB 以下** |
| **API 応答時間** | プリセット `/api/fronts` **< 50 ms**、FTS5 検索 **< 500 ms**、スレッド詳細 **< 100 ms** |
| **データ整合性** | `med_reply_delay IS NOT NULL` の著者が存在すること、`streamEarliestTs` の時間幅が常に `<= 14.0 日` であること |

---

## 7. テスト戦略

1. **単体・異常系シミュレーションテスト (`vitest`)**:
   - モック WebSocket サーバーで「HTTP 502」「ハンドシェイク中 RST」「確立後 RST」「Pong 無応答」「サイレント無通信」を実際に発生させ、`RelayConnection` が必ず再接続・復帰することを自動テスト。
   - `SqliteEventRepository` の External-Content FTS5 挿入・検索・14 日 prune 削除後の FTS5 整合性チェック（`INSERT INTO events_fts(events_fts) VALUES('integrity-check')`）。
   - `ServerScorer` の Dirty フラグスキップ動作、1 窓 1 回 Union-Find の出力一致検証、`med_reply_delay` 計算検証。
   - `POST /api/fronts/:id/backfill` のリレー全停止時 `503` 応答テスト。
2. **48 時間並走耐久テスト（実環境）**:
   - `repstream-v2` を本番リレー 5 本へ接続して 48 時間稼働させ、定量目標（第 6 章）を全項目実測チェックしてから本番切替へ進む。
