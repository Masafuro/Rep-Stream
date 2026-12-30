# RepStream v3 構想書（10 MB クラス・マイクロコスト ＆ リレー自然淘汰アーキテクチャ）

- **作成日**: 2026-12-30
- **ステータス**: Concept Draft
- **前提となる実運用知見**:
  - v1 調査: [2026-12-13_incident_and_health_audit.md](file:///home/ubuntu/Rep-Stream/REPORT/2026-12-13_incident_and_health_audit.md)
  - v2 17 日間実運用結果（2026-12-13〜12-30）:
    - リレー接続 FSM は 17 日間無停止・WAL は `141 KB` と完全安定。
    - 一方、全 5 リレーが落ちずに稼働し続けた結果、`relay.primal.net` 1 本から **40.8 万件の片方向スパム（DB 全体の 68%、スパム全体の 99.994%）** が流入して DB が **2.0 GB / 60.2 万件** に膨張。
    - スコアラーが全 60 万件を JS ヒープに展開して V8 上限（約 782 MB）で OOM → インラインフォールバックでメインスレッドも墜落し、**21,765 回のクラッシュループ** を引き起こした。

---

## 1. v3 のコンセプト：「アーカイブはリレーに任せ、頭脳と熱源だけを 10 MB に畳み込む」

Nostr 公開リレー（`nos.lol` / `yabu.me` / `r.kojira.io` 等）は裏側が `strfry` (C++ + LMDB) であり、**2〜3 年分の `kind:1` 本文を丸ごと持つ巨大な分散アーカイブ** としてすでに機能している。

RepStream が同じ本文と巨大転置索引（FTS5 trigram）を自前で抱え込む必要はない。  
v3 では発想を反転し、**「ブラックリストなし・LLM なし・いいねなし」の純粋数理を保ったまま、ストレージと計算負荷を物理的に極小化（10 MB クラス・完全放置可能）** する。

### 定量ターゲット（物理予算）

| 指標 | v1 (4.6日実測) | v2 (17日実測) | **v3 目標（上限保証）** |
|---|---:|---:|---:|
| **ディスク総量 (DB + WAL)** | 343 MB | 2,000 MB | **8〜15 MB（ハード上限 20 MB）** |
| **メモリ使用量 (RSS)** | 420 MiB | 782 MiB OOM | **40〜80 MiB（`mem_limit: 256m`）** |
| **スコア計算時間** | 11,400 ms | OOM (24s+) | **< 50 ms（単一スレッド完結・Worker 不要）** |
| **SSD 書き込み量** | ~6.4 GB/日 | ~数 GB/日 | **< 50 MB/日** |
| **リレー品質管理** | ゾンビ停止 | 泥水も全受信 | **S/N 比による自動リレー淘汰** |

---

## 2. 4 層の数理・データ構造アーキテクチャ

```mermaid
flowchart TB
    subgraph L0["Layer 0: リレー自然淘汰層（Relay Ecology）"]
        RP["ws FSM Pool ＋ リレー S/N 比評価<br/>(active / probation / quarantined)"]
    end

    subgraph L1["Layer 1: 構造アドミッション層（オンメモリ・0 バイト書込）"]
        DEDUP["重複排除 LRU ＋ 機械ゴミ / サイズ上限除外"]
        RING["2 段階メモリ待機リング（最大 30,000 件）<br/>① 孤立投稿  ② 未接続片方向投稿"]
    end

    subgraph L2["Layer 2: 圧縮 14 日著者グラフ（~2.5 MB）"]
        AUTH["authors (整数 ID + 32B pubkey + Rep)"]
        PAIR["author_daily_pairs (day, src_id, dst_id, reply, quote)"]
        PR["TypedArray PageRank (15〜30ms / 2MB)"]
    end

    subgraph L3["Layer 3: ホット議論キャッシュ（~5〜7 MB / ハード上限）"]
        HOT["直近 72h 接続会話 ＋ 14d 上位戦線ピン留め<br/>(最大 12,000〜15,000 投稿 / FTS5 廃止)"]
        MEMSEARCH["オンメモリ検索 (<10ms) ＋ NIP-50 補助"]
    end

    L0 -->|"raw kind:1"| DEDUP --> RING
    RING -->|"参照成立・昇格のみ"| L2
    RING -->|"参照成立・昇格のみ"| L3
    L2 -->|"Rep(v)"| L3
    L2 -.->|"有効議論寄与率をフィードバック"| L0
```

---

## 3. 各レイヤーの設計詳細

### 3.1 Layer 0：リレー自然淘汰（Relay Natural Selection / Crawl Budget）

「特定のドメインやユーザーを人間がブラックリスト管理する」のではなく、Google の Crawl Budget と同様に **数理的な信号対雑音比（S/N 比）でリレー自身を自動淘汰** する。

#### リレー別リアルタイム指標（スライディング 1 時間 / 6 時間窓）
各リレー $R$ について以下をメモリ集計する：
- $N_{\text{raw}}(R)$: 総受信数
- $r_{\text{noise}}(R)$: ノイズ率 $= (\text{機械ペイロード} + \text{過大投稿} + \text{未接続片方向}) / N_{\text{raw}}$
- $r_{\text{signal}}(R)$: 有効議論寄与率 $= (\text{昇格し } \text{Rep}>0 \text{ または 2 著者以上スレッドに寄与した独自投稿}) / N_{\text{raw}}$

#### 自動状態遷移（ブラックリスト不使用）
1. **`active`（通常購読）**:
   - 一定件数（例: 500 件以上）を観測した時点で、$r_{\text{noise}} > 0.90$ かつ $r_{\text{signal}} < 0.03$ が継続した場合、**自動的に `quarantined`（隔離・接続断）へ降格** し、クールダウン（例: 6 時間）に入る。
   - 今回の実測では `relay.primal.net` が即座に自動隔離され、`nos.lol` / `nostr.mom` / `yabu.me` / `r.kojira.io` は健全な `active` として残る。
2. **`probation`（抜き打ち再検査）**:
   - クールダウン満了後、10 分間（または 200 件）だけ再接続して S/N 比を再評価。改善していれば `active` に復帰、依然荒れていれば再び `quarantined`（最大 24 時間バックオフ）。
3. **安全弁（最小生存保証）**:
   - 各リージョン（`global` / `jp`）ごとに最低 1 本は必ず `active` を維持する（全滅防止）。
4. **将来拡張（NIP-65 自動発見）**:
   - 高 `Rep(v)` 著者の `kind:10002`（NIP-65）からリレー候補を自動収集し、`probation` 経由で自動編入できる余地を残す。

---

### 3.2 Layer 1：2 段階メモリ待機（トポロジーによるアドミッション制御）

v2 で DB の 68%（41 万件・約 1.4 GB）を占めた「使い捨て鍵が `e` タグを付けただけの片方向スパム」を、**ブラックリストを使わずグラフ接続性だけで永続層から締め出す**。

- **オンメモリ待機リング（固定長・上限メモリ約 15〜20 MB）**:
  1. **孤立投稿リング**（`e` / `q` なし、上限 20,000 件）
  2. **未接続片方向リング**（`e` / `q` があるが、参照先 `dst_event_id` がホット層にもリングにも未存在 **かつ** 送信者 `src_pubkey` の既知 `Rep == 0` かつ `in_deg == 0`、上限 10,000 件）
- **昇格（永続化）条件**:
  - 参照先 `dst_event_id` が既知（ホット層またはリング内に存在）→ 親がリング内なら親子同時に昇格
  - または送信者 `src_pubkey` がすでに `Rep > 0`（双方向コアに属する実績著者）
  - または待機中の投稿に他者から返信・引用が到着した瞬間 → 親子同時に昇格
- **効果**: 誰にも相手にされない片方向エアドロップスパムはリングの端から自動蒸発し、ディスク書き込みもグラフ計算コストも **ゼロ** になる。

---

### 3.3 Layer 2：圧縮 14 日著者グラフ（約 2.5 MB）

Author PageRank（Layer 2）は **「イベント一覧」ではなく「著者ペアの重み」の関数** であることをデータ構造にそのまま反映する。

#### 圧縮スキーマ（SQLite・整数 ID＋生バイナリ BLOB）
```sql
-- 1. 著者辞書＋PageRank 結果（10,000人 × ~70B ≒ 0.7 MB）
CREATE TABLE authors (
  id              INTEGER PRIMARY KEY,
  pubkey          BLOB NOT NULL UNIQUE,   -- 32 bytes (hex 64B の半分)
  pr_norm         REAL NOT NULL DEFAULT 0,
  n_eff           REAL NOT NULL DEFAULT 0,
  rep_score       REAL NOT NULL DEFAULT 0,
  clustering      REAL NOT NULL DEFAULT 0,
  med_reply_delay INTEGER,
  in_deg          INTEGER NOT NULL DEFAULT 0,
  out_deg         INTEGER NOT NULL DEFAULT 0,
  post_count      INTEGER NOT NULL DEFAULT 0,
  last_day        INTEGER NOT NULL        -- YYYYMMDD 相当の通し日番号
);

-- 2. 14日間・日次集約エッジ（50,000行 × ~32B ≒ 1.6 MB）
CREATE TABLE author_daily_pairs (
  day_id    INTEGER NOT NULL,
  src_id    INTEGER NOT NULL,
  dst_id    INTEGER NOT NULL,
  reply_cnt INTEGER NOT NULL DEFAULT 0,
  quote_cnt INTEGER NOT NULL DEFAULT 0,
  delay_sum INTEGER NOT NULL DEFAULT 0,   -- 返信遅延合計（秒）
  delay_cnt INTEGER NOT NULL DEFAULT 0,   -- 有効遅延サンプル数
  PRIMARY KEY (day_id, src_id, dst_id)
);
CREATE INDEX idx_pairs_day ON author_daily_pairs(day_id);
```

- **14 日ローリング削除**: `DELETE FROM author_daily_pairs WHERE day_id < ?` の 1 クエリ（数ミリ秒）。
- **PageRank 計算**:
  - `SELECT src_id, dst_id, SUM(reply_cnt), SUM(quote_cnt) FROM author_daily_pairs GROUP BY src_id, dst_id`
  - ノード数 ~10,000・エッジ ~40,000 の `Int32Array` / `Float64Array` で 35 反復 → **所要時間 15〜30 ms、メモリ 2 MB**。
- **`WITHOUT ROWID` は使わない**: 整数主キー (`INTEGER PRIMARY KEY`) によりセカンダリインデックスの肥大を完全防止。

---

### 3.4 Layer 3：ホット議論キャッシュ ＆ FTS5 廃止（約 5〜7 MB・上限保証）

```sql
-- 3. ホット議論イベント（最大 12,000〜15,000 件のハード上限 ≒ 4〜5 MB）
CREATE TABLE hot_events (
  row_id      INTEGER PRIMARY KEY,
  event_id    BLOB NOT NULL UNIQUE,       -- 32 bytes
  author_id   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  content     TEXT NOT NULL,              -- 最大 4,096 文字（または 8,192 文字）
  clean_len   INTEGER NOT NULL,
  lang        INTEGER NOT NULL,           -- 0..6 の 1 バイト整数列挙
  has_reply   INTEGER NOT NULL,
  has_quote   INTEGER NOT NULL,
  pinned      INTEGER NOT NULL DEFAULT 0  -- 1 = 7d/14d 上位戦線に属するため保持
);
CREATE INDEX idx_hot_created ON hot_events(created_at);

-- 4. ホット議論エッジ（整数 ID 参照のみ ≒ 0.5〜1 MB）
CREATE TABLE hot_edges (
  src_row_id  INTEGER NOT NULL,
  dst_event_id BLOB NOT NULL,             -- 親が未取得でも 32B で保持
  dst_author_id INTEGER,
  edge_type   INTEGER NOT NULL,           -- 0=reply, 1=root, 2=quote
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (src_row_id, dst_event_id, edge_type)
);
CREATE INDEX idx_hot_edges_dst ON hot_edges(dst_event_id);

-- 5. プロフィールキャッシュ（上位 2,000 人上限 ≒ 0.4 MB）
CREATE TABLE profiles (
  author_id    INTEGER PRIMARY KEY,
  name         TEXT,
  display_name TEXT,
  picture      TEXT,
  nip05        TEXT,
  updated_at   INTEGER NOT NULL
);
```

#### ハード上限とサイズ定常化の仕組み
1. **通常保持**: 直近 **72 時間** の昇格イベントを保持。
2. **長期戦線ピン留め（7d / 14d）**: 72 時間経過時、**各リージョン（`all` / `jp` / `global`）の上位戦線（例: Top 60）に含まれる投稿だけ `pinned = 1` で最大 14 日間保持**し、圏外の単発会話は削除。
3. **絶対ハードキャップ**: 万一バズが重なっても `hot_events` 総数が上限（例: **15,000 件**）を超えたら、`pinned = 0` の古い順から即時トリミング。**物理的に DB が 15〜20 MB を絶対に超えない**。
4. **FTS5 trigram の完全廃止**:
   - `hot_events` 最大 15,000 件（本文合計 3〜4 MB）はメモリに軽量インデックス（小文字化済み文字列配列）を持っても数 MB。
   - 日本語 1 文字・2 文字・英語・`#タグ`・著者名の AND 検索が **3〜8 ms** で完了し、v2 で 470 MB 食っていた `events_fts_data` と 534 MB 食っていた `event_hashtags`（合計 **1.0 GB**）が丸ごと消滅する。
5. **ディスクサイズ自動引き締め**:
   - `PRAGMA auto_vacuum = INCREMENTAL;` を有効化し、毎時 prune 時に `PRAGMA incremental_vacuum(200);` ＋ `PRAGMA wal_checkpoint(TRUNCATE);` を実行することで、ファイルサイズ自体も常に 10 MB クラスへ自動収束する。

---

### 3.5 省 I/O 書き込み ＆ 単一スレッド完結のスコアラー

- **書き込み間隔**: `5 秒` → **`60 秒`（または 500 昇格イベント）** に緩和。1 分に 1 回だけ単一トランザクションで `author_daily_pairs`・`hot_events`・`hot_edges`・カーソルをまとめて書き込む。
  - 再起動時に最大 60 秒分の未保存が消えても、起動時ブートストラップが数秒でリレーから補填するため実害ゼロ。
- **Worker スレッドの廃止（単一スレッド超高速計算）**:
  - PageRank 20 ms ＋ 戦線抽出（`24h` / `72h` / `7d` / `14d`）25 ms ＝ **合計 50 ms 未満・追加ヒープ 5 MB 未満**。
  - `worker_threads` 自体が不要になり、v2 で起きた「Worker OOM → インライン道連れクラッシュループ」という故障モードが構造的に消滅する。
  - もちろん Dirty フラグは継承し、増分 0 件なら計算も書込みも **完全スキップ（CPU 0%）**。

---

## 4. トレードオフの整理（何を捨て、何を守るか）

| 守るもの（100% 維持・強化） | 潔く捨てるもの |
|---|---|
| 14 日間の双方向コア PageRank `Rep(v)` | 14 日前の圏外・単発投稿の自前全文検索（FTS5） |
| 24h / 72h / 7d / 14d の言論戦線ランキング | 誰からも相手にされない片方向スパムの永続保存 |
| スレッド閲覧・構造グラフ・欠損親リレー補完 | 1 バイトも落とさない 5 秒単位 ACID 永続化 |
| NIP-07 / NIP-46 ログイン・直接投稿（Read-Only サーバー） | Worker スレッドによる大規模バッチ計算 |
| ブラックリストなし・LLM なしの純粋数理原則 | — |
| **NEW**: S/N 比によるリレー自動淘汰（環境圧の可視化） | — |

---

## 5. 検討・確認したいポイント（次のステップに向けて）

1. **「検索」の割り切りライン**:
   - 基本は `hot_events`（直近 72h の接続会話 ＋ 14d 上位戦線、最大 15,000 件）のオンメモリ爆速検索とする。
   - 必要であれば「結果が少ないときに NIP-50 リレー（`r.kojira.io` 等）へ補助検索するボタン」を付けるか、まずは自前 15,000 件検索だけでシンプルにいくか。
2. **リレー淘汰の可視化**:
   - 設定画面（`SettingsView`）に各リレーの **S/N 比（有効議論率 / ノイズ率）と状態（`active` / `probation` / `quarantined`）** を表示すると、RepStream ならではの「リレー生態系の観測」としてもかなり面白い。
3. **いまクラッシュループ中の現行 `repstream` コンテナの扱い**:
   - 現在も 50 秒に 1 回再起動を繰り返しているため、v3 を検討・設計している間、現行コンテナを **① 一旦停止しておく** か、**② `relay.primal.net` を外して DB をリセットする応急処置だけして安定させておく** かを選べる。
