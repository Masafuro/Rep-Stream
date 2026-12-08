# RepStream（仮）試作開発仕様書（v0.1：観測・数理検証ダッシュボード）

- **作成日**: 2026-12-08
- **ステータス**: Draft v0.1（実装着手用スペック）
- **関連文書**:
  - [RepStream_構想設計メモ.md](file:///c:/Users/User/Documents/AntogravityApp/PJ1_20261206/RepStream_構想設計メモ.md)
  - [RepStream_数理モデル検証レポート.md](file:///c:/Users/User/Documents/AntogravityApp/PJ1_20261206/RepStream_数理モデル検証レポート.md)

---

## 1. v0.1 の位置づけと確定方針

### 1.1 開発ゴール
開かれたマイクロWWW（Nostr）からリアルタイムに参照ストリームを常駐収集し、**「時系列ソートなし・計量（いいね）なし・ブラックリストなし・LLMなし」**の純粋なグラフ数理だけで、世界および日本の「言論戦争（成立した応酬・引用合戦）」を抽出・可視化・検証できる **常駐公開型 Web 観測ダッシュボード** を構築する。

### 1.2 確定した3つの設計方針
1. **実行環境**：最初から **常駐サーバー公開構成（VPS / Docker）** を前提に設計する（開発時はローカル Docker / Node で同一動作）。
2. **知能レイヤー**：v0.1 は **純粋な数理エンジン＋観測UIのみ** とする（AI実況・争点要約は v0.2 へ分離）。
3. **UIの方向性**：まずは **グラフ構造・スコア検証寄りの観測ダッシュボード** とし、モデルの比較・パラメータ調整・ボット分離の実証を最優先する。

### 1.3 v0.1 でやらないこと（Non-Goals）
- ユーザーログイン（NIP-07等）・フォロー管理・投稿／返信／Zap 送信機能（完全 Read-Only）
- LLM による自動要約・AI実況（v0.2 拡張枠としてインターフェース余地のみ確保）
- 動画・大量画像の自動インライン再生（帯域・安全性のため基本テキスト＋明示リンク／任意展開）

---

## 2. システムアーキテクチャ（VPS / Docker 常駐構成）

### 2.1 全体構成図

```mermaid
flowchart LR
    subgraph Relays["Nostr 公開リレー群（Global + JP）"]
        R1["nos.lol / primal / nostr.mom"]
        R2["yabu.me / r.kojira.io"]
    end

    subgraph Container["Docker コンテナ：RepStream Server (Node.js / TypeScript)"]
        Ing["Ingestor<br/>（常駐 WebSocket 購読 ＋ 衛生フィルタ）"]
        BF["Backfiller<br/>（欠損親ポスト ＆ kind:0 補完）"]
        DB[("SQLite (WALモード)<br/>/data/repstream.db")]
        Scorer["Math Engine<br/>（長期 Author PageRank ＆ 戦線算出）"]
        API["HTTP API / Static Server<br/>（Hono / Fastify）"]

        Ing -->|"参照イベント蓄積"| DB
        BF <-->|"欠損ID / kind:0"| DB
        DB <--> Scorer
        Scorer --> API
        DB --> API
    end

    Proxy["リバースプロキシ<br/>（Caddy HTTPS または Cloudflare Tunnel）"]
    Browser["観測ダッシュボード UI<br/>（React + Vite + グラフ可視化）"]

    Relays <-->|"WSS ストリーム"| Ing
    Relays <-->|"単発 REQ 補完"| BF
    API <--> Proxy
    Proxy <--> Browser
```

### 2.2 技術スタック選定

| 領域 | 採用技術 | 選定理由 |
| :--- | :--- | :--- |
| **ランタイム / 言語** | **Node.js 22+ / TypeScript** | ネイティブ WebSocket 標準搭載。収集・数理・API・UI を TypeScript で統一でき開発速度が最高。 |
| **データベース** | **SQLite（WAL モード / `better-sqlite3`）** | VPS 1台・Docker ボリューム1つでゼロ運用。30日分の参照イベント（数十万〜数百万行）でもメモリキャッシュ併用で高速動作。単一ファイルでバックアップ・移行が容易。 |
| **HTTP API** | **Hono**（`@hono/node-server`） | 超軽量・型安全。将来 Cloudflare Workers 等へ一部移植したくなっても互換性が高い。 |
| **フロントエンド** | **React + TypeScript + Vite** | 観測ダッシュボードの対話的なフィルタ・スライダー・タブ切替を素早く実装。 |
| **グラフ可視化** | **Cytoscape.js** または **d3-force / Canvas** | 戦線内の `e`（返信木）と `q`（引用DAG）をインタラクティブに描画・ノード選択可能。 |
| **コンテナ / 公開** | **Docker + Docker Compose + Caddy（または Cloudflare Tunnel）** | ローカル再現性と VPS への1コマンド展開を両立。 |

---

## 3. データ収集・正規化・補完仕様

### 3.1 接続リレー設定（`config/relays.json`）
設定ファイルで外部管理し、再ビルドなしで増減可能とする。
- **Global 圏（初期）**：`wss://nos.lol`, `wss://relay.primal.net`, `wss://nostr.mom`
- **JP 圏（初期）**：`wss://yabu.me`, `wss://r.kojira.io`

### 3.2 常駐ストリーム収集（Ingestor）
1. **初回ブートストラップ**：DB が空または最終取得から空白がある場合、各リレーへ `until` ページング（最大数ページ・リレーあたりpolite間隔 300ms）で直近数時間〜十数時間分を取得。
2. **リアルタイム購読**：各リレーに対して `["REQ", subId, { kinds: [1], since: now }]` を常時維持。切断時は指数バックオフ（2秒→4秒→…最大60秒）で自動再接続。
3. **プロトコル衛生フィルタ（前処理）**：
   - `created_at` が `now + 300s` より未来、または `now - 30d` より古い異常イベントは破棄。
   - **機械ペイロード除外**：先頭 `{` 末尾 `}` の JSON 文字列、および空白なしの40文字以上 Base64/Hex 連打ペイロードを除外（除外件数はメトリクスとして記録）。
   - **言語タグ判定**：かな文字を含むものを `JP`、その他を `ZH` / `RU` / `AR` / `KO` / `LATIN` / `OTHER` に軽量分類。
   - **クリーンテキスト長算出**：URL・`nostr:` URI・ハッシュタグを除去した純粋な文字数 `clean_len` を保存。

### 3.3 参照エッジ抽出（NIP-10 / NIP-18 / NIP-27）
1. **`e` タグ（返信）**：`marker === "root"` および `marker === "reply"` を優先解釈。マーカー無しの旧形式は先頭を `root`、末尾を `reply` とする。
2. **`q` タグおよび `e` タグの `mention`（引用）**：`edge_type = 'quote'` として抽出。本文中の `nostr:nevent1...` / `nostr:note1...` も補助的に参照有無フラグとして記録。
3. **ターゲット著者の解決**：参照先 `dst_event_id` が DB に存在する場合はその `pubkey`、未取得の場合は NIP-10 の第5要素 / NIP-18 `q` タグの第4要素（64文字hex）から補完。

### 3.4 欠損親ポスト ＆ プロフィール（`kind:0`）補完（Backfiller）
- **欠損親ポスト補完**：戦線ランキング上位（例：Top 50）に含まれる `dst_event_id` のうち DB 未保存のIDをバッチ収集し、リレーへ `{ ids: [...], kinds: [1] }` で単発照会（取得済み／取得不能フラグを付けて無限リトライ防止）。
- **プロフィール補完**：上位戦線および上位著者の `pubkey` に対し `{ kinds: [0], authors: [...] }` でバッチ照会し、`profiles` テーブルにキャッシュ（TTL 24時間）。

### 3.5 データ保持ポリシー（Pruning）
ディスク肥大を防ぐため、1時間ごとに以下を実行する：
- **孤立ポスト（`is_isolated = 1` かつ他ポストから参照されていない）**：24時間経過後に本文を破棄（統計カウントのみ保持可）。
- **参照に関与するポストおよびエッジ**：**30日間保持**（長期 Author PageRank と最大30日時間フィルターの基盤）。

---

## 4. データベース設計（SQLite）

```sql
-- 1. 収集イベント（参照に関与するものは30日保持、孤立ポストは24h保持）
CREATE TABLE events (
  id           TEXT PRIMARY KEY,
  pubkey       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  content      TEXT NOT NULL,
  clean_len    INTEGER NOT NULL,
  lang         TEXT NOT NULL,          -- 'JP', 'LATIN', 'ZH', etc.
  is_isolated  INTEGER NOT NULL,       -- 1: 孤立つぶやき, 0: 参照あり
  has_reply    INTEGER NOT NULL,
  has_quote    INTEGER NOT NULL,
  relay_mask   TEXT NOT NULL,          -- 受信リレー名CSVまたはJSON
  is_backfill  INTEGER NOT NULL DEFAULT 0,
  ingested_at  INTEGER NOT NULL
);
CREATE INDEX idx_events_created ON events(created_at);
CREATE INDEX idx_events_pubkey  ON events(pubkey, created_at);
CREATE INDEX idx_events_iso_ts  ON events(is_isolated, created_at);

-- 2. 参照エッジ（Post -> Post、有向）
CREATE TABLE edges (
  src_event_id TEXT NOT NULL,
  dst_event_id TEXT NOT NULL,
  src_pubkey   TEXT NOT NULL,
  dst_pubkey   TEXT,                   -- 判明している参照先著者
  edge_type    TEXT NOT NULL,          -- 'reply' | 'root' | 'quote'
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (src_event_id, dst_event_id, edge_type)
);
CREATE INDEX idx_edges_created ON edges(created_at);
CREATE INDEX idx_edges_dst     ON edges(dst_event_id);
CREATE INDEX idx_edges_authors ON edges(src_pubkey, dst_pubkey, created_at);

-- 3. ハッシュタグ（将来の共起・概念グラフ検証用）
CREATE TABLE event_hashtags (
  event_id   TEXT NOT NULL,
  tag        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, tag)
);
CREATE INDEX idx_hashtags_tag ON event_hashtags(tag, created_at);

-- 4. プロフィールキャッシュ (kind:0)
CREATE TABLE profiles (
  pubkey       TEXT PRIMARY KEY,
  name         TEXT,
  display_name TEXT,
  picture      TEXT,
  nip05        TEXT,
  updated_at   INTEGER NOT NULL
);

-- 5. 長期著者メトリクス（バックグラウンド定期算出）
CREATE TABLE author_metrics (
  pubkey          TEXT PRIMARY KEY,
  pr_norm         REAL NOT NULL,       -- 正規化飽和PageRank (N * pi)
  n_eff           REAL NOT NULL,       -- 有効参照者数 (exp(H))
  rep_score       REAL NOT NULL,       -- 参照格 Rep(v)
  clustering      REAL NOT NULL,       -- 局所クラスタリング係数
  med_reply_delay INTEGER,             -- 中央返信遅延(秒)、不明はNULL
  in_deg          INTEGER NOT NULL,
  out_deg         INTEGER NOT NULL,
  post_count      INTEGER NOT NULL,
  window_days     INTEGER NOT NULL,
  computed_at     INTEGER NOT NULL
);

-- 6. リレー・衛生統計ログ（ダッシュボード監視用）
CREATE TABLE ingest_stats (
  bucket_ts       INTEGER PRIMARY KEY, -- 5分単位のUNIX時刻
  total_received  INTEGER NOT NULL,
  machine_dropped INTEGER NOT NULL,
  isolated_count  INTEGER NOT NULL,
  reply_count     INTEGER NOT NULL,
  quote_count     INTEGER NOT NULL
);
```

---

## 5. 数理エンジン仕様（v0.2 確定版 ＋ 検証用パラメータ外部化）

### 5.1 時間二層モデル
- **長期層（バックグラウンド 5〜10分ごと再計算）**：過去 14〜30 日間の全異著者エッジ（`src_pubkey != dst_pubkey`）から著者ごとの参照格 $\text{Rep}(v)$・クラスタリング係数 $C(v)$・中央返信遅延 $\tau_{\text{med}}(v)$ を算出し `author_metrics` およびメモリへ保持。
- **戦線抽出層（時間フィルター窓）**：ユーザーが指定した時間窓（`1h / 3h / 24h / 72h / 7d / 30d`）内の参照エッジから弱連結成分（戦線 $F$）を構築し、各モデルでスコアを算出。

### 5.2 著者参照格（Model C ベース）
1. 異著者ペア $(u \to v)$ の飽和重み：
   $$w(u \to v) = \ln\bigl(1 + e_{uv} + \beta \, q_{uv}\bigr)$$
2. 飽和著者グラフ上で減衰率 $d = 0.85$ の PageRank を35反復で計算し $\tilde{\pi}(v) = N \cdot \pi(v)$ とする。
3. 流入重み分布 $p_{uv}$ から有効参照者数 $N_{\text{eff}}(v) = \exp(-\sum_u p_{uv}\ln p_{uv})$ を計算する。
4. 著者の参照格（オプションでボット遅延・クラスタリング補正をオン／オフ切替可能）：
   $$\text{Rep}(v) = \tilde{\pi}(v) \cdot \ln\bigl(1 + \max(0.25, N_{\text{eff}}(v))\bigr) \cdot \eta_{\text{bot}}(v)$$
   - デフォルトは $\eta_{\text{bot}}(v) = 1.0$（純粋グラフ）。検証スライダーで「5秒未満即レス減衰」や「`clustering == 0` 減衰」をONにして比較可能とする。

### 5.3 比較対応モデル（ダッシュボード上で切替・並走比較）
検証のため、同一戦線集合に対して以下4モデルを切り替え可能とする：
- **Model A（Naive Count）**：戦線内投稿数 $|V_F|$（計量ベースライン）
- **Model B（Raw Circular PR）**：素の Post×Author 循環 PageRank 合計
- **Model D（Pure Graph War）**：テキスト長を一切使わない純粋グラフ戦線スコア
- **Model E（Discourse War Index ── デフォルト）**：
  $$\text{WarIndex}(F) = M_{\text{ref}}(F) \times K_{\text{combat}}(F) \times G_{\text{battle}}(F) \times S_{\text{discourse}}(F)$$
  - $M_{\text{ref}}(F) = \sum_{(u \to v) \in E_F, u \neq v} \ln(1 + e_{uv}^{(F)} + \beta\, q_{uv}^{(F)}) \cdot \text{Rep}(u)$
  - $K_{\text{combat}}(F) = \bigl(\max(0,\; K_{\text{eff}}(F) - 1)\bigr)^{\alpha_k}$
  - $G_{\text{battle}}(F) = \bigl(0.3 + \gamma_b\, B(F) + \gamma_h\, U_{\text{nonHub}}(F) + \ln(1 + L_{\text{alt}}(F))\bigr) \cdot \bigl(1 + \gamma_q \ln(1 + Q(F))\bigr)$
  - $S_{\text{discourse}}(F) = \rho_{\text{sub}}^{\alpha_s} \cdot \ln(1 + \tilde{\ell})$

### 5.4 動的パラメータ一覧（UIスライダーからリアルタイム調整可能）

| パラメータ | デフォルト値 | 意味・検証ポイント |
| :--- | ---: | :--- |
| `beta`（引用倍率） | `2.5` | 返信に対して引用（`q`）を何倍重視するか |
| `gamma_b`（双方向応酬係数） | `1.4` | `A ↔ B` 相互反撃の重み（スター型リンチ抑制） |
| `gamma_h`（非ハブ残存係数） | `0.8` | 最多投稿者（AI窓口等）抜きで残る他者間応酬の重み |
| `gamma_q`（戦線内引用拡大） | `0.5` | 引用エッジ数による戦線拡大ボーナス |
| `sub_threshold`（実質文字閾値） | `35` | 実質発言とみなす最小クリーン文字数（JP/Globalで調整検証） |
| `alpha_s`（実質率のべき乗） | `1.5` | GIF・絵文字連打スレッドをどれだけ強く抑えるか |
| `bot_damp`（ボット構造減衰） | `OFF` | 即レス（中央遅延<5秒）かつ低クラスタリング著者の減衰トグル |

---

## 6. HTTP API 仕様（Read-Only）

| エンドポイント | メソッド | 概要・主なクエリ |
| :--- | :---: | :--- |
| `/api/status` | `GET` | リレー接続状態、総イベント数、直近1時間の流速、孤立率、機械ペイロード除外率、最終PageRank計算時刻 |
| `/api/fronts` | `GET` | 戦線ランキング取得。`window=1h\|3h\|24h\|72h\|7d\|30d`, `region=all\|global\|jp`, `model=A\|B\|D\|E`, `limit=50`, および5.4節の動的パラメータ群 |
| `/api/fronts/:rootOrId` | `GET` | 特定戦線の全データ（全ポスト、欠損補完済み親、全 `e`/`q` エッジ配列、参戦者プロフィール＋`author_metrics`、スコア4因子詳細内訳） |
| `/api/fronts/:rootOrId/backfill` | `POST` | その戦線の欠損親ポスト・未解決プロフィールをリレーから即時再照会（レート制限付き） |
| `/api/authors` | `GET` | 著者診断一覧。`sort=rep\|pr\|neff\|posts\|delay`, `limit=100` |

---

## 7. 観測ダッシュボード UI 仕様（3ビュー構成）

デザイン方針は「**データサイエンス観測計器 × 戦線インスペクター**」（ダークモード基調、高情報密度、1画面で数理の効き具合が直感的に分かる設計）。

### View 1：戦線観測ボード（トップ画面）
- **上部コントロールバー**：
  - 時間フィルター：`1h` / `3h` / `24h` / `72h` / `7d` / `30d`
  - 圏域フィルター：`All` / `Global` / `JP`
  - モデル比較切替：`Model A (計量)` / `Model B (素PR)` / `Model D (純グラフ)` / `Model E (言論戦争指数)`
  - 折りたたみ式 **「数理チューニング・パネル」**（5.4節のスライダーを動かすと即座にランキング再計算・順位変動を表示）
- **戦線リスト（テーブル＋展開カード）**：
  - 順位、戦線スコア（および `M_ref` / `K_combat` / `G_battle` / `S_discourse` の4因子ミニバー）
  - 対戦構造バッジ：`投稿数` / `参戦人数 (Keff)` / `双方向ペア (bidir)` / `非ハブ残存 (nonHub)` / `最大往復 (alt)` / `引用 (q)` / `実質文字中央値`
  - 参戦者アイコン群（上位3〜5名）と、戦線の起点・代表発言スニペット

### View 2：戦線インスペクター（グラフ可視化 ＆ 応酬ツリー）
戦線をクリックすると開く詳細観測画面（左右2ペイン）：
- **左ペイン：インタラクティブ参照グラフ**
  - ノード＝各ポスト（色＝著者、枠サイズ＝被参照数、欠損親は点線枠）
  - エッジ＝実線（`e` 返信）、太い破線・ハイライト色（`q` 引用）
  - グラフ上で「スター型か・往復チェーンか・引用で別クラスタと繋がっているか」が一目で視認でき、ノードクリックで右ペインの該当発言へ同期スクロール
- **右ペイン：応酬ツリー ＆ 発言詳細**
  - スレッド階層表示 / 時系列表示の切替
  - 各発言に著者名（`kind:0`）・`Rep(v)` バッジ・親からの返信遅延（秒）・参照元ハイライト・Nostr外部クライアント（njump.me 等）への確認リンクを表示
- **上部スコア解剖バー**：この戦線の計算内訳（各因子の実数値）＋欠損親補完ボタン

### View 3：著者・ボット診断 ＆ リレー監視ビュー
- **著者メトリクス比較**：`Rep(v)` 上位著者と「投稿数上位（連投ボット候補）」を並べて表示し、`inDeg`・`Neff`・`clustering`・`medReplyDelay` によってボットがどう分離されているかを検証（散布図：`投稿数 vs Rep(v)`、または `medReplyDelay vs clustering`）。
- **リレー＆衛生メトリクス**：各リレーの接続状態、直近の受信流速、孤立率、機械ペイロード除外率の推移。

---

## 8. デプロイ・運用・セキュリティ要件

### 8.1 ディレクトリ ＆ Docker 構成
```text
repstream/
├── config/relays.json
├── server/                 # Node.js + TypeScript (Ingestor, Backfiller, Scorer, Hono API)
├── web/                    # React + Vite 観測ダッシュボード（本番は server から静的配信）
├── data/                   # Docker Volume マウント先 (repstream.db)
├── Dockerfile              # マルチステージビルド（単一コンテナ完結）
└── docker-compose.yml      # RepStream 本体 (+ 任意で Caddy / cloudflared)
```
- **VPS 推奨最小スペック**：vCPU 1〜2 / RAM 1〜2GB / SSD 20GB〜（月額数百円〜1,000円クラスの最小VPSで十分稼働）。
- **HTTPS 公開**：Caddy（自動TLS）または Cloudflare Tunnel で公開。SSH は鍵認証のみ、不要ポート閉鎖。

### 8.2 セキュリティ ＆ リレーマナー
- **XSS / 悪意あるコンテンツ対策**：Nostr 生テキストはすべてプレーンテキストとして厳格エスケープ描画。外部URLは `rel="noopener noreferrer"`、画像はデフォルト非表示または明示クリック展開。
- **API 保護**：`/api/fronts` 等のパラメータ再計算には短時間キャッシュ＋IPベース簡易レート制限を適用。`/backfill` はクールダウン付き。
- **リレーへの配慮**：接続リレー数は 5〜6 本に絞り、切断時の指数バックオフ・補完クエリのバッチ化を徹底。

---

## 9. 実装マイルストーン（段階的リリース計画）

| Milestone | ゴール | 完了確認項目 |
| :--- | :--- | :--- |
| **M1：収集＆DB基盤** | Docker コンテナで複数リレーから常駐収集し、SQLite に参照グラフが蓄積される | 5リレー同時接続・再接続・衛生フィルタ・`events`/`edges` 蓄積・Pruning が安定稼働 |
| **M2：数理エンジン＆API** | 長期 Author PageRank と Model A/B/D/E の戦線スコア API・補完が動く | `/api/fronts` で時間窓・圏域・動的パラメータ変更に応じてミリ秒〜数百msで応答 |
| **M3：観測ダッシュボードUI** | View 1〜3 がブラウザで動作し、グラフ可視化とモデル比較ができる | 戦線ボード・パラメータスライダー・Cytoscape/d3 参照グラフ・著者/ボット診断が連携動作 |
| **M4：VPS連続稼働＆実地検証** | VPS で72時間〜1週間連続稼働させ、日本語圏・グローバル圏の戦線品質を検証 | 長期蓄積で日本語圏の言論戦争が浮上するか、ボット耐性・Bridging拡張（v0.3）の課題を特定 |
