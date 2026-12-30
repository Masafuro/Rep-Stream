# RepStream v3 実装・マイルストーン計画書（Zero-Disk 純オンメモリ版）

- **作成日**: 2026-12-30
- **ステータス**: Finalized Plan (Option A: Zero-Disk Stateless In-Memory)
- **前提文書**: [v3_microcost_architecture.md](file:///home/ubuntu/Rep-Stream/PLAN/v3_microcost_architecture.md)
- **対象リポジトリ**: `/home/ubuntu/Rep-Stream`（`v2-final` タグ保全後、ブランチ `v3` でクリーン刷新）
- **公開 URL**: `https://repstream.arle.cc`（既存 `cloudflared` → `http://repstream:3000` をそのまま継承）

---

## 1. 確定コンセプト：「ディスク 0 バイト・外部 DB ゼロ・完全ステートレス」

「シンプル・軽量・高速・安定」を突き詰め、**SQLite・Redis・スナップショットファイル・C++ ネイティブビルド・Worker スレッド・`./data` ボリュームをすべて撤去** する。

| 項目 | v2 (17日実測) | **v3 確定仕様（Zero-Disk 版）** |
|---|---|---|
| **ディスク使用量 / 書き込み** | 2,000 MB / 数 GB/日 | **0 バイト / 0 B/s**（`./data` マウント廃止・完全 `read_only: true`） |
| **外部 DB / ネイティブ依存** | `better-sqlite3`（C++ ビルド要） | **ゼロ**（純 TypeScript/JS のみ。Dockerfile から `python3/make/g++` 撤去） |
| **コンテナメモリ上限** | `1536m`（782 MB で 21,765 回 OOM） | **`mem_limit: 256m`**（ハード上限付き Map で実使用 ~60–100 MiB に収束） |
| **スコア計算** | `worker_threads`（24s で OOM） | **単一スレッド完結（< 50 ms）**（`scorerWorker.ts` 撤去） |
| **全文検索** | FTS5 trigram (470 MB) + タグ表 (534 MB) | **オンメモリ線形検索（< 10 ms）**（最大 15,000 ホット投稿） |
| **リレー品質管理** | 全受信（Primal スパム 99.994% 直撃） | **Layer 0 リレー自然淘汰**（S/N 比で自動隔離 `quarantined` → 再検査 `probation`） |
| **再起動時の挙動** | DB から読込 | 起動直後にリレーから直近数時間〜1 日分を数秒でブートストラップし、そのまま最大 14 日分へ自然蓄積 |

---

## 2. アーキテクチャ ＆ モジュール設計

```mermaid
flowchart TB
    subgraph L0["Layer 0: リレー自然淘汰層 (server/relay/)"]
        RP["ws FSM Pool ＋ S/N 比評価<br/>(active / probation / quarantined)"]
    end

    subgraph L1["Layer 1: 2 段階メモリ待機 (server/ingestor.ts)"]
        HYG["重複 LRU(100k) ＋ 機械ゴミ / 8KB 上限除外"]
        RING["isolatedRing(20k) ＋ unlinkedRing(10k)"]
    end

    subgraph MEM["MemoryStore (server/store/memoryStore.ts) — ハード上限保証"]
        L2["Layer 2: 14 日著者グラフ<br/>authors(最大 25k) ＋ dailyPairs(14 日日次集約)"]
        L3["Layer 3: ホット議論ストア<br/>hotEvents(最大 15k: 72h＋14dピン留め) ＋ hotEdges ＋ profiles(2k)"]
    end

    subgraph APP["単一スレッド Scorer / Backfiller / Hono API"]
        SC["Dirty駆動 Scorer (<50ms) ＋ オンメモリ検索 (<10ms)"]
        BF["Backfiller (欠損親 / kind:0 単発補完)"]
        API["Hono API ＋ 静的 UI 配信"]
    end

    L0 -->|"raw kind:1"| HYG --> RING
    RING -->|"参照成立・昇格のみ"| MEM
    MEM <--> SC
    MEM <--> BF
    BF <-->|"単発 REQ"| L0
    SC --> API
    MEM --> API
    SC -.->|"Rep>0 & S/N フィードバック"| L0
    SC -.->|"Rep>0 著者集合"| L1
```

### 2.1 Layer 0：リレー自然淘汰（`server/relay/relayEcology.ts` + `relayPool.ts`）
- 実績ある v2 の `ws` FSM（[relayConnection.ts](file:///home/ubuntu/Rep-Stream/server/relay/relayConnection.ts)）を継承し、リレーごとに生態系状態 `ecologyState: 'active' | 'probation' | 'quarantined'` を管理。
- **スライディング計測（直近 1 時間 / 6 時間窓）**:
  - `rawReceived`: 有効フォーマットの `kind:1` 受信数
  - `noiseCount`: 機械ペイロード ＋ 過大投稿 ＋ 未接続片方向（`unlinkedRing` 落ち）
  - `signalCount`: 昇格して 2 著者以上の接続エッジまたは `Rep > 0` 議論に寄与した独自投稿数
  - `noiseRate = noiseCount / rawReceived`、`signalRate = signalCount / rawReceived`
- **自動遷移ルール（60 秒毎ウォッチドッグ内で評価）**:
  - **`active` → `quarantined`（自動隔離・切断）**: `rawReceived >= 500` かつ `noiseRate >= 0.88` かつ `signalRate <= 0.04`（ただし **同一リージョン `global` / `jp` の最後の `active` 1 本は隔離しない安全弁**）。
  - 隔離クールダウン: `6h → 12h → 24h`（指数延長・上限 24h）。
  - **`quarantined` → `probation`（抜き打ち再検査）**: クールダウン満了で再接続し、統計をリセットして `10 分間`（または `300 件`）観測。通過（`noiseRate < 0.85` または `signalRate > 0.05`）で `active` 復帰、未達で再隔離。
- **初期設定**: 現行 5 リレー（`relay.primal.net` 含む）をそのまま載せ、設定画面から `relay.primal.net` の自動隔離を実観測できるようにする。

### 2.2 Layer 1：2 段階メモリ待機（`server/ingestor.ts`）
- **衛生・物理制限**:
  - `id` / `pubkey` 小文字正規化、`[now - 14d, now + 300s]`
  - `seenEventIds` 重複排除 LRU（上限 `100,000` 件）
  - 本文サイズ上限 `8,192` 文字超を除外（`oversized_dropped`）、機械ペイロード除外（`machine_dropped`）
- **2 段階待機リング**:
  1. `isolatedRing`（上限 `20,000` 件）: `e`/`q` タグなし
  2. `unlinkedRing`（上限 `10,000` 件）: `e`/`q` タグありだが、参照先 `dst_event_id` が `MemoryStore` にも待機リングにも未存在 **かつ** 送信者・参照先がいずれも既知 `Rep > 0` 著者ではない
- **昇格条件**（起動直後の立ち上げ猶予として `hotEvents < 1,500` の間は `dst_pubkey` 判明エッジも緩やかに昇格）:
  - 参照先 `dst_event_id` が `MemoryStore` または待機リング内に存在（待機リングの親も同時昇格）
  - または送信者・参照先のいずれかが既知 `Rep > 0` 著者
  - または待機リング内の投稿が他者から参照された瞬間（親子セットで昇格）
- **ディスク書き込みゼロ**: 昇格イベントはそのまま `MemoryStore` へ即時反映（フラッシュタイマーやバッチ TX 自体が不要になり、さらにシンプル化！）。

### 2.3 固定上限 `MemoryStore`（`server/store/memoryStore.ts`）
すべてのコレクションに明確なハードキャップを持ち、**メモリ使用量が数学的に一定上限で頭打ち** になる。

| コレクション | 上限 / 保持期間 | 想定 RAM | 役割 |
|---|---|---:|---|
| `authors` | 最大 **25,000 人** / 14 日 | ~4 MB | `pubkey -> AuthorRecord`（メトリクス・投稿数・最終活動日） |
| `dailyPairs` | 14 日分・最大 **80,000 ペア** | ~8 MB | `dayId -> Map<"src:dst", {reply, quote, delaySum, delayCnt}>` |
| `hotEvents` | 最大 **15,000 件**（72h 通常＋14d ピン留め） | ~18 MB | ホット会話イベント本体（＋小文字化済み検索用文字列キャッシュ） |
| `hotEdges` | `hotEvents` 従属（最大 **30,000 本**） | ~6 MB | `src -> dst` エッジ・`dstEventId -> Set<edgeKey>` 逆引き索引 |
| `profiles` | 最大 **2,000 人** / 24h TTL | ~1 MB | `kind:0` プロフィールキャッシュ |
| `ingestStats` | 14 日分（5 分バケット最大 4,032 件） | ~0.5 MB | 統計バケット（1h / 24h / 30m 集計） |
| `missingCache` | 最大 **10,000 件** / 24h TTL | ~1 MB | 取得不能親 ID の再試行抑制 |
| `isolatedRing` + `unlinkedRing` + `seenIds` | 20k + 10k + 100k | ~25 MB | Layer 1 待機＆重複排除 |
| **総計（Node.js ベース含む）** | — | **~65–100 MiB** | **`mem_limit: 256m` の半分以下で常時安定** |

- **毎時 `prune(nowSec)`**:
  - 14 日超過の `dailyPairs`・`ingestStats`・未参照 `authors` を削除
  - `pinned = false` かつ 72 時間超過の `hotEvents`、および `pinned = true` かつ 14 日超過の `hotEvents` を削除（残存エッジ参照中の親は保護）
  - ハード上限（15,000 件）超過時は `pinned = false` の古い順から即時トリムし、孤児になった `hotEdges` を一掃

### 2.4 単一スレッド Scorer ＆ オンメモリ検索（`server/scorer.ts`）
- `scorerWorker.ts` を完全削除し、`scripts/build-server.mjs` は `server/index.ts` 1 本のみビルド。
- **Dirty フラグ付き単一直列ループ（2 分間隔）**:
  - `changeSeq` 未変化なら **完全スキップ（CPU 0%）**。
  - **Layer 2 PageRank（10 分間隔または初回）**: `dailyPairs`（14 日集約）から `computeAuthorMetricsFromAggregates()` を実行（~15–30 ms）。`med_reply_delay` も `delaySum / delayCnt` から算出。更新された `Rep > 0` 著者集合を `ServerIngestor` と `RelayPool` へ即時共有。
  - **Layer 3 戦線抽出（2 分間隔・増分あり時のみ）**: `hotEvents` / `hotEdges` に対し `extractFrontsForRegions()` で `24h` / `72h` / `7d` / `14d` × `all` / `jp` / `global` を一括算出（~20–30 ms）。
  - **上位戦線自動ピン留め**: `7d` / `14d` の各リージョン Top 60 戦線に属するイベント ID を `pinned = true` に更新。
- **オンメモリ検索（< 10 ms）**:
  - `hotEvents`（最大 15,000 件）とプロフィール名・本文ハッシュタグをメモリ上で直接照合し、マッチしたイベントを含む 2-hop サブグラフへ `extractFronts()` を適用。

### 2.5 API・UI・Dockerfile の整理
- **`package.json`**: `better-sqlite3`, `@types/better-sqlite3` を削除！
- **`Dockerfile`**: `python3 make g++` インストール層を撤去し、純粋な `node:22-alpine` 2 ステージビルド（軽量・高速・脆弱性面積最小）へ簡素化。
- **`docker-compose.yml`**:
  - `mem_limit: 256m`
  - `volumes: - ./data:/data` を削除！（完全 `read_only: true` ＋ 必要最小限 `tmpfs: /tmp` のみ）
- **`/api/status` & `SettingsView.tsx`**:
  - `phase: 'v3'`, `storageMode: 'memory-only (zero-disk)'`
  - メモリ使用量 (`memoryRssMb`, `memoryHeapMb`)、`hotEvents / 15,000`（うち `pinnedEvents`）、`isolatedRing` / `unlinkedRing` 保持数
  - リレーごとの `ecologyState`（`ACTIVE` / `PROBATION` / `QUARANTINED`）・`noiseRatePct`・`signalRatePct`・再検査予定時刻を表示。

---

## 3. マイルストーン計画（M0〜M5）

```mermaid
flowchart LR
    M0["M0: v2-final タグ<br/>v3ブランチ・依存削除"]
    M1["M1: MemoryStore<br/>ハード上限ストア実装"]
    M2["M2: Layer 0 & 1<br/>リレー淘汰・2段階待機"]
    M3["M3: 単一スレッドScorer<br/>ピン留め・メモリ検索"]
    M4["M4: API・UI・Docker<br/>256m / Zero-Disk化"]
    M5["M5: 本番起動＆検証<br/>repstream.arle.cc 復帰"]

    M0 --> M1 --> M2 --> M3 --> M4 --> M5
```

| Milestone | 内容 | 完了条件（DoD） |
|---|---|---|
| **M0** | `main` に `v2-final` タグ作成 → `v3` ブランチ作成。`better-sqlite3`・`server/db/*`・`server/scorerWorker.ts` 撤去準備。 | `v2-final` タグ存在、`v3` ブランチで `npm install` 完了（ネイティブ依存ゼロ）。 |
| **M1** | `server/store/memoryStore.ts` 実装（14 日日次ペア・15,000 件ハードキャップ・ピン留め保護・オンメモリ検索・毎時 prune）。 | 20,000 件投入後の自動トリム（15,000 件厳守）・14 日パージ・検索・`med_reply_delay` の単体テスト全パス。 |
| **M2** | `server/relay/relayEcology.ts` 実装＋`RelayPool` 統合、`server/ingestor.ts` を 2 段階待機リング（孤立 20k + 未接続片方向 10k）へ刷新。 | 95% ノイズ模擬リレーの自動隔離 (`active -> quarantined -> probation -> active`)、地域別最後の 1 本保護、片方向スパム 10,000 件で `hotEvents = 0` のテスト全パス。 |
| **M3** | `server/scorer.ts`・`server/scorerCompute.ts`・`server/backfiller.ts` を `MemoryStore` 直結・単一スレッド完結・自動ピン留めへ刷新。 | 15,000 イベント＋10,000 著者ベンチで全計算 **< 150 ms**・検索 **< 20 ms**・Dirty スキップ確認。 |
| **M4** | `server/index.ts`・`src/api/serverClient.ts`・`src/components/SettingsView.tsx` 更新、`Dockerfile`・`docker-compose.yml`（`mem_limit: 256m`・ボリューム削除）刷新。 | `typecheck` / `typecheck:server` / `npm test` / `build` / `build:server` 全パス。 |
| **M5** | 旧 `data/repstream.db*`（2.0 GB）を削除、v3 を `repstream` コンテナ（`mem_limit: 256m`）で起動し `https://repstream.arle.cc` の復帰・RSS・リレー淘汰動作を確認。 | `https://repstream.arle.cc/readyz` = `200 healthy`、RSS **< 120 MiB**、ディスク書込 **0 B**、OOM 再起動 **0 回**。 |
