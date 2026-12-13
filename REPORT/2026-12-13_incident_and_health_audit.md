# RepStream 稼働状況・障害および全体健全性 調査レポート

- **調査日時**: 2026-12-13 11:58〜12:10 JST
- **対象環境**:
  - リポジトリ: `/home/ubuntu/Rep-Stream` (`main` @ `c402e82`)
  - コンテナ: `repstream` (`rep-stream-repstream`, Node.js `v22.23.5`, 連続稼働 403,823 秒 = 約 4日16時間 / 2026-12-08 19:48:26 JST 起動)
  - 補助コンテナ: `cloudflared` (`cloudflare/cloudflared:latest`, 正常稼働中)
- **調査方針**: 本調査は読み取り専用（コード改修・設定変更・コンテナ再起動なし）で実施。

---

## 1. エグゼクティブサマリー

サイト上で全 5 リレーが `error` 表示となり直近 1 時間（および直近 24 時間）の受信が 0 件になっていた現象を起点に、稼働中のコンテナ・SQLite DB・サーバー/フロントエンド実装を横断調査した。

| # | 重要度 | 事象 | 概要 |
|---|---|---|---|
| **F-01** | **Critical** | 全 5 リレーの `error` 状態での永久停止（ゾンビ化） | Node.js `v22.23.5` (undici `WebSocket`) がハンドシェイク失敗時に `onclose` を発火しない仕様＋`RelayClient` が `onclose` のみに再接続を依存＋ウォッチドッグが `error` 状態を対象外としているため、一度接続失敗を踏むと二度と復旧しない。 |
| **F-02** | **High** | 異常なディスク書き込み量（29.4 GB / 4.6日）と 48 MB WAL 居座り | 500ms 毎の極小バッチ FTS5 trigram 更新＋全 5 リレー個別カーソル更新＋無受信中でも 10 分ごとに `author_metrics` 全 8,030 行を `DELETE`→`INSERT` しているため、SSD 書き込み増幅が著しい。 |
| **F-03** | **High** | DB 容量の急増（342.74 MB / 実質 3.5 日稼働）と 14 日稼働時のスケーリング懸念 | FTS5 trigram の `content` 二重保持（129.6 MB / 全体の 44%）と、返信型エアドロップスパム 34,360 件（全投稿の 43.8%）が DB を圧迫。全リレー生存で 14 日運用すると 1.6〜2.0 GB 規模へ膨張する見込み。 |
| **F-04** | **Medium** | 「過去 14 日間」表示に対する「時間幅: 1398.6日」の矛盾と `windowDays` 飽和 | 欠損親補完（`is_backfill=1`）で取り込んだ 2023 年の古い親投稿が保持され、`MIN(created_at)` が全件対象になっているため UI 表示が矛盾し、PageRank の `windowDays` も初日から 14 に飽和する。 |
| **F-05** | **Medium** | サーバーモードで `med_reply_delay` が全件 `NULL` | `ServerScorer` が `replyDelaysByAuthor` を渡していないため、全 8,030 著者の `med_reply_delay` が `NULL`。`/api/authors?sort=delay` および `bot_damp=true` の即レスボット減衰がサーバー側で機能していない。 |
| **F-06** | **Medium** | スコアラーの計算負荷（11.4 秒 / 回）・タイマー競合・アイドル時空回り | 受信 0 件でも 2.5 分 / 10 分ごとに Worker を起動し、同一ウィンドウ内で Union-Find を 3 重実行（計 15 回）。`shortTimer` (150s) と `fullTimer` (600s) が整数倍で重なり競合しうる。累計 CPU 時間 324 分（平均 4.8%）。 |
| **F-07** | **Medium** | サイレント障害（ログ欠如・UI/ヘルスチェック上の誤認） | 4.6 日間でコンテナログは 4 行のみ（リレー切断・エラーログ 0 件）。全滅中も `ingest.running=true`・「サーバー常駐収集中」表示・`/healthz` 200・手動バックフィル API が 200 で「見つかりませんでした」を返す。 |
| **F-08** | **Low** | その他細部の不整合・設計確認事項 | `totalAuthors` の揺れ（7,547 vs 8,030）、`ingest_stats` の重複計上、`trendingTerms` 常時空配列、`SettingsView` での `lastError`/`lastMessageAt` 非表示、プロフィール充足率 4.1%、`ev.id`/`pubkey` 正規化不統一など。 |

---

## 2. 最重大事象の詳細調査

### [F-01] 全 5 リレーの `error` 永久停止（ゾンビ化）

#### 2.1 ネットワーク・リレー疎通確認（正常）
`repstream` コンテナ内から対象 5 リレーへ新規 WebSocket 接続テストを実施した結果、すべて 1 秒前後で正常に `OPEN` した。

```text
Node.js version in container: v22.23.5
wss://nos.lol          OPEN in 1029 ms
wss://relay.primal.net OPEN in  923 ms
wss://nostr.mom        OPEN in  936 ms
wss://yabu.me          OPEN in  128 ms
wss://r.kojira.io      OPEN in  155 ms
```

一方、稼働中プロセス（PID 1）の `/proc/1/net/tcp` および `/proc/1/net/tcp6` を確認したところ、**外部 443 番ポートへの ESTABLISHED 接続は 0 本**であった。ネットワーク障害ではなく、プロセス側が再接続を完全に停止している状態である。

#### 2.2 再現実験：Node.js `v22.23.5` (undici) `WebSocket` の挙動
コンテナ内の `node v22.23.5` にて各種異常系を再現したところ、以下の決定的な差異が確認された。

| 失敗パターン | 発火イベント列 | 最終 `readyState` |
|---|---|---|
| 接続確立後の TCP RST | `open` → `close (1006)` | `3 (CLOSED)` |
| 接続確立後の TCP FIN | `open` → `close (1006)` | `3 (CLOSED)` |
| 接続確立後の不正フレーム | `open` → `error` → `close (1006)` | `3 (CLOSED)` |
| **ハンドシェイク時 HTTP 502** | **`error` のみ（`onclose` 未発火）** | **`0 (CONNECTING)` で固着** |
| **ハンドシェイク中 TCP RST** | **`error` のみ（`onclose` 未発火）** | **`0 (CONNECTING)` で固着** |
| **接続拒否 (`ECONNREFUSED`)** | **`error` のみ（`onclose` 未発火）** | **`0 (CONNECTING)` で固着** |
| **DNS 名前解決失敗** | **`error` のみ（`onclose` 未発火）** | **`0 (CONNECTING)` で固着** |

※ 3 秒以上待機しても `onclose` は一切発火せず、`readyState` は `0 (CONNECTING)` のまま遷移しないことを確認済み。エラーメッセージは `Received network error or non-101 status code.` であった。

#### 2.3 コード上の 3 重の噛み合わせ
1. **[`src/nostr/relayClient.ts` (L182-L196)](file:///home/ubuntu/Rep-Stream/src/nostr/relayClient.ts#L182-L196)**:
   - `ws.onerror` は `this.lastError = 'Connection error'; this.state = 'error'; this.emitState();` のみを実行し、`this.scheduleReconnect()` を呼ばない。
   - 再接続は `ws.onclose` 内にしか記述されていないため、ハンドシェイク失敗時に `onclose` が発火しない Node 22 環境では**再接続タイマーが二度とスケジュールされない**。
   - さらに `this.ws` 参照も破棄されず `readyState === WebSocket.CONNECTING (0)` のまま残るため、仮に外部から `connect()` を再呼出ししても L70 のガードに弾かれる。
2. **[`server/ingestor.ts` (L466-L483)](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L466-L483)**:
   - 無通信リレー救済用のウォッチドッグ `checkSilentRelays()` が以下で始まっている：
     ```ts
     if (status.state !== 'open' || status.lastMessageAt === null) continue;
     ```
   - これにより `state === 'error'`（あるいは `connecting`/`reconnecting` 張り付き）のリレーは**ウォッチドッグから完全に除外**される。
3. **[`server/backfiller.ts` (L230-L234)](file:///home/ubuntu/Rep-Stream/server/backfiller.ts#L230-L234)**:
   - `getHealthyClients()` は `state === 'open'` のみ返すため、リレー脱落とともに欠損親ポスト・プロフィール補完も順次機能低下し、全滅時に完全停止した。

#### 2.4 リレー脱落タイムライン（`/api/status` 実測）
稼働開始（`2026-12-08 19:48:26 JST`）以降、一時切断後の再接続でハンドシェイク失敗を踏んだリレーから順に 1 本ずつ永久脱落していった。

| 脱落順 | リレー | 地域 | 最終受信 (`lastMessageAt`, JST) | 起動後経過 | 停止からの経過 | 累計受信 (メモリ) |
|---:|---|---|---|---:|---:|---:|
| 1 | `wss://yabu.me` | JP | 2026-12-08 22:01:11 | 2.2 時間 | 約 110.0 時間 | 865 |
| 2 | `wss://relay.primal.net` | GLOBAL | 2026-12-09 14:08:32 | 18.3 時間 | 約 93.8 時間 | 304,300 |
| 3 | `wss://r.kojira.io` | JP | 2026-12-10 04:53:01 | 33.1 時間 | 約 79.1 時間 | 7,872 |
| 4 | `wss://nos.lol` | GLOBAL | 2026-12-12 10:32:40 | 86.7 時間 | 約 25.4 時間 | 90,516 |
| 5 | `wss://nostr.mom` | GLOBAL | 2026-12-12 10:32:52 | 86.7 時間 | 約 25.4 時間 | 42,446 |

**波及影響（日別イベント取得数の急落）**:
- `yabu.me` が起動 2 時間で、`r.kojira.io` が 33 時間で脱落したため、12/10 以降は **JP リレーが完全に 0 本** となっていた。
- 12/12 10:32 JST に `nos.lol` と `nostr.mom` が 12 秒差で同時に脱落（一時的なネットワーク/DNS 揺らぎと推測）した時点で全滅。

| 日付 (JST) | 全投稿 (`is_backfill=0`) | うち JP 投稿 | 主な生存リレー状況 |
|---|---:|---:|---|
| 2026-12-08 | 32,787 | 655 | 5 本 → 夜に `yabu.me` 脱落 |
| 2026-12-09 | 26,095 | 721 | 4 本 → 午後に `primal.net` 脱落 |
| 2026-12-10 | 7,713 | 217 | 3 本 → 早朝に `r.kojira.io` 脱落（JP全滅） |
| 2026-12-11 | 8,391 | 242 | 2 本（`nos.lol`, `nostr.mom` のみ） |
| 2026-12-12 | 3,343 | 91 | 10:32 に残 2 本同時脱落（全滅） |
| 2026-12-13 | 0 | 0 | 0 本 |

---

## 3. その他の違和感・異変の詳細調査

### [F-02] 異常なディスク書き込み量（29.4 GB / 4.6 日）と 48 MB WAL 居座り

#### 実測値
- `docker stats --no-stream`:
  - `repstream`: `MEM 419.9 MiB / 1.5 GiB (27.33%)` / **`BLOCK I/O 16.6 MB / 29.4 GB`**
- `/proc/47091/io`（`node dist-server/index.js` プロセス単体）:
  - `rchar`: `209.59 GB` (`syscr`: 5,366 万回 — OS ページキャッシュ経由の頻繁な読み取り)
  - `wchar`: `14.46 GB` (**`syscw`: 1,402 万回**)
  - `write_bytes`: **`14.74 GB`**（WAL 書き込み＋チェックポイント書戻し等で Docker 側ブロック I/O 計上は約 2 倍の 29.4 GB）
- `data/` 実ファイルサイズ（調査時点 12/13 11:58 JST）:
  - `repstream.db`: `311,152,640 bytes` (**297 MB**, mtime `12/13 11:38`)
  - `repstream.db-wal`: `48,142,232 bytes` (**46 MB**, mtime `12/13 11:58`)
  - `repstream.db-shm`: `98,304 bytes` (96 KB, mtime `12/13 11:58`)

「SSD 書き込みを抑えるため孤立投稿をメモリリングバッファに逃がす」設計意図に対して、**342 MB の DB を作るために 29.4 GB（約 85 倍以上）のディスク書き込み**が発生している。さらに**受信 0 件の直近 25 時間も 10 分ごとに WAL への書き込みが止まっていない**。

#### 特定された書き込み増幅要因
1. **500ms フラッシュ毎の 5 リレー個別カーソル更新（[`server/ingestor.ts` L448-L463](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L448-L463)）**:
   - `flushNow()` は `txUpsertBatch()` の外で `for (const cfg of this.configs)` を回し、**1 リレーずつ独立した autocommit トランザクション**で `upsertRelayCursor()` を実行している。
   - しかも「前回から増分があったリレー」ではなく `fetched > 0` の全リレーを毎回更新するため、起動 2 時間で停止した `wss://yabu.me` の `relay_cursors.updated_at` まで停止 85 時間後の `1797039172`（全滅直前）で上書きされ続けていた。
2. **500ms 刻みの極小バッチによる FTS5 trigram セグメント書込増幅（[`server/ingestor.ts` L24](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L24), [`server/db/sqliteRepository.ts` L369](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L369)）**:
   - `FLUSH_INTERVAL_MS = 500` で数件ずつ `events_fts`（trigram インデックス、現在 97.17 MB）へコミットするため、大量の B-tree セグメント生成と自動マージが繰り返される。
3. **無受信時も含む 10 分ごとの `author_metrics` 全削除＋全件挿入（[`server/scorer.ts` L151-L153, L283](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L151-L153), [`server/db/sqliteRepository.ts` L863-L881](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L863-L881)）**:
   - `FULL_INTERVAL_MS = 600_000` ごとに差分チェックなしで `full` 再計算を走らせ、`replaceAuthorMetrics()` で `DELETE FROM author_metrics`＋全 8,030 行の `INSERT` を毎回実行している（`author_metrics.computed_at` は直近 11:58 JST の値に全行更新されていた）。
4. **WAL ファイルの非縮小（[`server/db/sqliteRepository.ts` L517](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L517)）**:
   - 定期 prune 時は `PRAGMA wal_checkpoint(PASSIVE)` のみ実行しており `TRUNCATE` は `close()` 時しか呼ばれない。そのため一度 48 MB まで膨らんだ `repstream.db-wal` はファイルサイズが減らず、常時 DB サイズ（`dbSizeMb`）に 46 MB 分計上され続ける。
5. **複数リレー重複イベントに対する無条件 `UPDATE`（[`server/db/sqliteRepository.ts` L371-L383](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L371-L383)）**:
   - 既存イベントが別リレー（または同一リレー再送）で再到着した際、変更有無の判定なしに `stmtUpdateExistingEvent.run(...)` を発行している。

---

### [F-03] DB 容量肥大化（342.74 MB）の内訳とスパム・スケーリング懸念

#### 3.1 SQLite `dbstat` による容量内訳（`repstream.db` 本体 297 MB）

| 論理グループ | オブジェクト名 | サイズ (MB) | 全体比 | 備考 |
|---|---|---:|---:|---|
| **FTS5 trigram** | `events_fts_data` + `_content` + `_docsize` + `_idx` | **129.59 MB** | **43.6%** | `_data` 97.17 MB / `_content` 31.34 MB |
| **エッジ本体＋索引** | `edges` + autoindex + 4 index | **62.67 MB** | **21.1%** | 73,611 行 |
| **投稿本体＋索引** | `events` + autoindex + 3 index | **57.93 MB** | **19.5%** | 78,506 行（総文字数 2,311 万文字） |
| **ハッシュタグ＋索引** | `event_hashtags` + autoindex + 2 index | **44.82 MB** | **15.1%** | 162,277 行（うち **86% がスパム4タグ**） |
| **著者メトリクス等** | `author_metrics` + `profiles` + `ingest_stats` 他 | **1.72 MB** | **0.6%** | 8,030 著者 / 306 プロフィール |

※ これに `repstream.db-wal`（45.91 MB）＋ `-shm`（0.09 MB）を加えて **計 342.74 MB**。`freelist_count = 4` のため空きページ断片化ではなく実データ・インデックスサイズそのもの。

#### 3.2 容量を押し上げている 3 つの要因
1. **FTS5 が external content (`content='events'`) 未使用**:
   - [`server/db/sqliteRepository.ts` (L112-L116)](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L112-L116) の `events_fts` は独立コンテンツ型のため、`events_fts_content`（31.34 MB）に全投稿の `id` と `content` が丸ごと二重保存されている。さらに trigram 転置索引 `events_fts_data` が 97.17 MB を占める。
2. **返信型 ETH エアドロップスパムの大量蓄積（DB の 43.8%）**:
   - `event_hashtags` 上位 4 タグが異常に突出している：
     - `#crypto`: 36,596 件 / `#web3`: 34,361 件 / `#airdrop`: 34,360 件 / `#eth`: 34,360 件
   - 実態は `2,004` 個の使い捨て pubkey による ETH エアドロップ誘導スパム（例: `https://ai.evmnest.cc/?ref=...`）**34,360 件**（主に `wss://relay.primal.net` から流入）。
   - `e` タグ付き（`has_reply=1`）で投稿されるため孤立リングバッファを素通りして SQLite に永続化され、**`events` の 43.8%、`edges` の 46.7%（34,360 本、うち `dst_pubkey=NULL` が 27,184 本）、`event_hashtags` の 86.1%（約 38.5 MB）**を占有している。
   - ※ 一方でランキング品質面では、Layer 2 の双方向コア PageRank が有効に機能し、8,030 著者中 3,196 著者が `rep_score = 0` に収束したことで上位フロントへの汚染は防げていた（ストレージ・計算コスト面のみが直撃を受けている状態）。
3. **長文スパム・改修前 `ps2:*` ペイロードの残存**:
   - 5,000 文字超の投稿が 347 件（計 6.17 MB、上位 2 pubkey の多言語 SEO URL 羅列ボットだけで 5.56 MB）。
   - 最大 132,178 文字を含む `ps2:*` 暗号ペイロードが 1,231 件（3.22 MB）DB に残っている。ただし `ingested_at` を確認したところ `2026-12-08 17:41〜19:48:19 JST` のみに集中しており、`c402e82`（`COLON_CIPHER_TOKEN_REGEX` 追加）のコンテナ起動（`19:48:26 JST`）以降は 0 件だったため、新規流入は正常にブロックされており、既存残存分のみが 14 日経過まで残る状態。

#### 3.3 14 日間フル稼働時の試算（懸念点）
現状の 78,506 件は、**`primal.net` が 18 時間で脱落・JP 2 本も早期脱落した状態**での 3.5 日分である。仮に全 5 リレーが正常稼働し続けた場合、12/08〜12/09 ペース（約 3 万件/日）で 14 日間蓄積すると約 42 万件（現状の約 5.3 倍）に達し、**DB 容量 1.6〜2.0 GB・`full` スコア計算 60 秒超・コンテナメモリ上限 (`1536m`) 逼迫・月間 SSD 書き込み 200 GB 超**のリスクがある。

---

### [F-04] 「過去 14 日間」表示に対する「時間幅: 1398.6日」の矛盾と `windowDays` 飽和

- **現象**: 設定画面に「常駐インデックス（過去 14 日間）」と表示されている直下に **`時間幅: 1398.6日`** と表示されている。
- **原因**:
  1. `ServerBackfiller.backfillEvents()`（[`server/backfiller.ts` L147-L173](file:///home/ubuntu/Rep-Stream/server/backfiller.ts#L147-L173)）は、スレッドの欠損親投稿を `is_backfill = 1` として（14 日ゲートを通さず）保存する。現在 14 日より古いバックフィル投稿が **16 件**存在し、最古は `2023-02-12 20:17:35 JST` (`created_at = 1676200655`, `ref_cnt = 1`)。
  2. `txPrune`（[`server/db/sqliteRepository.ts` L444-L450](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L444-L450)）は「直近 14 日以内のエッジから参照されている親投稿は削除しない」設計のため、これら 16 件は意図通り保持されている（16 件すべて `ref_cnt >= 1` を確認）。
  3. しかし、`getStorageSummary()`（[`sqliteRepository.ts` L943](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L943)）および `getAuthorPairAggregates()`（[L621](file:///home/ubuntu/Rep-Stream/server/db/sqliteRepository.ts#L621)）が **`is_backfill = 0` に絞らず全行の `MIN(created_at)` を取得**している。
- **副作用**:
  - UI の「時間幅」が実体（通常収集分は約 3.9 日：`2026-12-08 11:53`〜`2026-12-12 10:32`）と大きく乖離して `1398.6日` になる。
  - [`server/scorerCompute.ts` (L94-L97)](file:///home/ubuntu/Rep-Stream/server/scorerCompute.ts#L94-L97) で `windowDays = Math.max(1, Math.min(14, Math.ceil((latestTs - earliestTs) / 86400)))` を算出しているため、稼働 1 日目であっても古い親投稿を 1 件補完した瞬間に **`windowDays` が常に上限 `14` に張り付く**（実測 `min_wd = 14, max_wd = 14`）。

---

### [F-05] サーバーモードで `med_reply_delay` が全件 `NULL`

- **実測**:
  - `author_metrics` テーブル全 8,030 行のうち `med_reply_delay IS NOT NULL` は **0 件**。
  - `/api/authors?sort=delay&limit=3` を叩くと、すべて `delay: null` の著者が `pubkey` 昇順で返る。
- **原因**:
  - [`server/scorerCompute.ts` (L98-L106)](file:///home/ubuntu/Rep-Stream/server/scorerCompute.ts#L98-L106) および [`server/scorer.ts` (L399-L404)](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L399-L404) が `computeAuthorMetricsFromAggregates()` を呼び出す際、引数オブジェクトに `pairs` と `postCountByAuthor` しか渡しておらず、`replyDelaysByAuthor` が未実装（`undefined`）のままになっている（ブラウザ側 `computeAuthorMetrics()` のみ計算している）。
- **影響**:
  - `/api/authors?sort=delay` が機能しない。
  - `bot_damp=true` 指定時の即レスボット減衰（`medReplyDelay < 5` で `etaBot = 0.15` / `0.4`）がサーバー側では一度も発動しない。

---

### [F-06] スコアラーの計算負荷・タイマー競合・アイドル時空回り・鮮度錯覚

1. **計算負荷と重複処理（`lastComputeMs = 11,424 ms`, 累計 CPU 時間 323 分 55 秒）**:
   - [`server/scorerCompute.ts` (L141-L154)](file:///home/ubuntu/Rep-Stream/server/scorerCompute.ts#L141-L154) は `full` 実行時に 5 ウィンドウ（`24h`, `72h`, `7d`, `14d`, `all`）× 3 リージョン（`all`, `jp`, `global`）= **15 回** `extractFronts()` を実行する。
   - 各呼び出しごとに全量 `lightEvents` / `lightEdges` に対してフィルタ・`collapseEventPairEdges`・`UnionFind` を毎回やり直しており、同一ウィンドウの `all` / `jp` / `global` で同じグラフ構築を 3 重に計算している。
2. **無受信時の空回り**:
   - 新規イベントやエッジが増えていない状態（直近 25 時間）でも、2.5 分ごとに `short` Worker、10 分ごとに `full` Worker を起動して SQLite を全走査し、`author_metrics` を全書換し続けている。
3. **`shortTimer` (150s) と `fullTimer` (600s) の周期衝突**:
   - [`server/scorer.ts` (L147-L153, L200)](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L147-L153) では `600_000 = 4 × 150_000` の整数倍で同時に `setInterval` が登録されており、`if (this.stopped || this.computing) return;` の排他制御があるため、10 分の節目に先に発火した `short` が実行中だと `full` のティックが黙ってスキップされうる（または逆）。
4. **`referenceTs = latestTs` による鮮度錯覚**:
   - [`server/scorerCompute.ts` (L113)](file:///home/ubuntu/Rep-Stream/server/scorerCompute.ts#L113) と [`server/scorer.ts` (L385)](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L385) は時間窓の基準時刻を `nowSec` ではなく `latestTs`（DB 内最新投稿時刻）にしているため、25 時間以上リレーが全停止している現在でも「24時間」タブには 25〜49 時間前の話題が通常通り並び、設定画面を開くまで収集停止に気付きにくい。

---

### [F-07] サイレント障害（可観測性・UI・ヘルスチェックの盲点）

1. **コンテナログがほぼ無音（4.6 日間で計 4 行）**:
   - `docker logs repstream` には起動時の 2 行と 14 日 prune の 2 行しか出力されておらず、5 リレーの切断・エラー・再接続試行・ウォッチドッグ発動・スコアラー処理時間などの運用ログが一切出ていない。`ServerIngestor` が `new RelayClient(cfg.url)` に `onStateChange` コールバックを渡しておらず、`RelayClient` 自身もエラー内容（`event.error?.message`）を破棄して固定文字列 `'Connection error'` に丸めている。
2. **フロントエンド上の正常誤認**:
   - 全 5 リレーが `error` でも `ingest.running` は `true` のままのため、[`src/App.tsx` (L132)](file:///home/ubuntu/Rep-Stream/src/App.tsx#L132) は `statusMessage: 'サーバー常駐収集中'` を設定し、ホーム画面・検索結果画面に異常警告は一切出ない。
   - [`src/components/SettingsView.tsx` (L92-L100)](file:///home/ubuntu/Rep-Stream/src/components/SettingsView.tsx#L92-L100) は `/api/status` が返す `r.lastError` や `r.lastMessageAt` を表示していない。
3. **手動バックフィル API の誤解を招く応答**:
   - 全リレー `error` 中にスレッド画面から「未取得の親を補完」（`POST /api/fronts/:id/backfill`）を押すと、`getHealthyClients()` が空配列を返し、API は **`200 OK { foundEvents: 0, foundProfiles: 0 }`** を返却し、さらに該当フロントに **60 秒のクールダウン**を課す。ユーザーには「追加の欠損親ポストは見つかりませんでした」と表示され、リレー未接続による失敗であることが伝わらない。
4. **`/healthz` と Docker ヘルスチェック**:
   - [`server/index.ts` (L72-L75)](file:///home/ubuntu/Rep-Stream/server/index.ts#L72-L75) の `/healthz` は常に `200 ok` を返すのみで、コンテナ定義（[`docker-compose.yml`](file:///home/ubuntu/Rep-Stream/docker-compose.yml)）にも `healthcheck` は未設定。

---

### [F-08] その他の軽微な違和感・設計上の確認事項

| 項目 | 詳細 | 該当箇所 |
|---|---|---|
| **`totalAuthors` の数値揺れ** | `/api/status` は `storage.totalAuthors = 7,547`（`events` の distinct pubkey）、`/api/fronts` は `stats.totalAuthors = 8,030`（`author_metrics` 件数＝参照先 `dst_pubkey` を含む）を返し、`App.tsx` が同じ `stats.totalAuthors` に交互に上書きしている。 | [`server/index.ts` L101](file:///home/ubuntu/Rep-Stream/server/index.ts#L101), [`server/scorer.ts` L361](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L361), [`src/App.tsx` L125,L167](file:///home/ubuntu/Rep-Stream/src/App.tsx#L125) |
| **`ingest_stats` の重複計上** | 同一イベントが複数リレーから届いた場合も毎回 `ingestRawEvent` で `ingest_stats` に加算される（累計 `533,667` = 全 5 リレーの `relay_cursors.total_fetched` 合算）。 | [`server/ingestor.ts` L293,L333](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L293) |
| **`trendingTerms` 常時空配列** | `ServerScorer.queryFronts()` は `trendingTerms: []` を固定返却している（現状フロントでも未使用）。 | [`server/scorer.ts` L357,L477](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L357) |
| **プロフィール充足率 4.1% と未取得親 37,265 件** | `profiles` は 306 件 / 7,547 著者（上位 30 フロントの上位 6 著者のみ自動補完対象＋リレー全停止で更新停止）。`edges` 73,611 本のうち 39,941 本（54.3% / 37,265 ユニーク ID）は親投稿が DB に未存在（大半はエアドロップスパムの参照先）。`missing_cache` は 24h TTL prune により現在 0 件。 | [`server/scorer.ts` L568-L589](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L568-L589), [`server/backfiller.ts`](file:///home/ubuntu/Rep-Stream/server/backfiller.ts) |
| **検索時 2-hop 展開による大スレッドのスコア差** | キーワード検索時はヒットした投稿から 2-hop のみ展開するため、大規模スレッドでは通常一覧と投稿数・スコアが一部異なる（例: `9e200c0344` が通常 164 件 / `bitcoin` 検索時 146 件。スケーラビリティとのトレードオフ）。 | [`server/scorer.ts` L409-L458](file:///home/ubuntu/Rep-Stream/server/scorer.ts#L409-L458) |
| **起動時遅延リレーのギャップ欠落** | `bootstrapAndSubscribe()` で初回接続に 10 秒超かかったリレーは履歴取得をスキップし、`liveFilter.since` が `prevNewest` ではなく `now - 300`（5 分前）に丸められる。 | [`server/ingestor.ts` L204-L253](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L204-L253) |
| **Hex 正規化と署名検証の差異** | `backfiller.ts` は `ev.id`/`ev.pubkey` を `.toLowerCase()` 正規化するが、`ingestor.ts` は未正規化のまま保存する。また、取り込み時のイベント ID ハッシュ・Schnorr 署名 (`sig`) 検証は速度優先で未実施。 | [`server/ingestor.ts` L268,L319-L320](file:///home/ubuntu/Rep-Stream/server/ingestor.ts#L268), [`server/backfiller.ts` L121,L124](file:///home/ubuntu/Rep-Stream/server/backfiller.ts#L121) |

---

## 4. 正常動作が確認できた項目（参考）

調査の結果、以下の領域は設計通り健全に動作していた。

- **Layer 2 双方向コア PageRank によるスパム耐性**: 34,360 件・2,004 著者のエアドロップスパムが DB に流入しているにもかかわらず、8,030 著者中 3,196 著者が `rep_score = 0` に収束し、`/api/fronts`（`all` / `jp` / 検索）の上位はすべて実在ユーザーの議論スレッドで構成されていた。
- **機械ペイロード除外 (`c402e82` 以降)**: `COLON_CIPHER_TOKEN_REGEX` 適用後の `ps2:*` 新規流入は 0 件。累計 533,667 受信のうち 328,996 件（61.6%）の機械ペイロードが正常にドロップされていた。
- **検索・API 応答速度**: プリセットヒット時は `0 ms`（HTTP 往復含め 8〜74 ms）、FTS5 検索（`q=bitcoin`）は `421 ms` で応答。
- **インフラ・セキュリティ設定**: `cloudflared` トンネルは断続的な QUIC 再接続を自動復旧しながら安定稼働中。`repstream` コンテナは `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, 非 root (`node`) ユーザー実行で適切に保護されており、ホストのディスク（使用率 22% / 空き 86 GB）・メモリ（空き/利用可能 6.1 GB）にも十分な余裕がある。
