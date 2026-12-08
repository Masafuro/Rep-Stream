import React, { useEffect, useMemo, useRef, useState } from 'react';
import cytoscape, { type Core as CyCore } from 'cytoscape';
import {
  ArrowLeft,
  ExternalLink,
  GitBranch,
  List,
  Network,
  RefreshCw,
} from 'lucide-react';
import type {
  AuthorMetrics,
  FrontSummary,
  StoredEdge,
  StoredEvent,
  StoredProfile,
} from '../core/types';
import { db } from '../storage/db';
import {
  displayAuthorName,
  formatDateTime,
  formatDelay,
  formatScore,
  njumpEventUrl,
  pubkeyColor,
  shortHex,
} from '../utils/format';

interface FrontInspectorProps {
  front: FrontSummary;
  profiles: Map<string, StoredProfile>;
  authorMetrics: Map<string, AuthorMetrics>;
  theme: 'light' | 'dark';
  onBack: () => void;
  onBackfillFront: (eventIds: string[], pubkeys: string[]) => Promise<number>;
}

interface TreeItem {
  event: StoredEvent;
  depth: number;
  parentId: string | null;
  edgeType: 'reply' | 'root' | 'quote' | null;
  delaySec: number | null;
}

const URL_EXTRACT_REGEX = /https?:\/\/[^\s<>()]+/gi;

export const FrontInspector: React.FC<FrontInspectorProps> = ({
  front,
  profiles,
  authorMetrics,
  theme,
  onBack,
  onBackfillFront,
}) => {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [edges, setEdges] = useState<StoredEdge[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(front.topEventId);
  const [viewMode, setViewMode] = useState<'tree' | 'chrono'>('tree');
  const [layoutMode, setLayoutMode] = useState<'breadthfirst' | 'cose'>('breadthfirst');
  const [backfilling, setBackfilling] = useState(false);
  const [backfillMsg, setBackfillMsg] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const cyContainerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<CyCore | null>(null);
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Load full events and edges for this front from IndexedDB
  useEffect(() => {
    let cancelled = false;
    async function load() {
      const idSet = new Set(front.eventIds);
      const [evList, edgeList] = await Promise.all([
        db.events.bulkGet(front.eventIds),
        db.edges.where('src_event_id').anyOf(front.eventIds).toArray(),
      ]);

      const validEvents = evList
        .filter((e): e is StoredEvent => Boolean(e))
        .sort((a, b) => a.created_at - b.created_at);

      // Also fetch any newly backfilled parent events referenced by edgeList
      const extraDstIds = Array.from(
        new Set(edgeList.map((e) => e.dst_event_id).filter((id) => !idSet.has(id))),
      );
      if (extraDstIds.length > 0) {
        const extraEvs = (await db.events.bulkGet(extraDstIds)).filter(
          (e): e is StoredEvent => Boolean(e),
        );
        validEvents.push(...extraEvs);
        validEvents.sort((a, b) => a.created_at - b.created_at);
      }

      if (!cancelled) {
        setEvents(validEvents);
        setEdges(edgeList);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [front.id, front.eventIds, reloadNonce]);

  const eventById = useMemo(() => {
    const map = new Map<string, StoredEvent>();
    for (const ev of events) map.set(ev.id, ev);
    return map;
  }, [events]);

  const missingIds = useMemo(() => {
    const missing = new Set<string>();
    for (const edge of edges) {
      if (!eventById.has(edge.dst_event_id)) {
        missing.add(edge.dst_event_id);
      }
    }
    return Array.from(missing);
  }, [edges, eventById]);

  // Build Cytoscape graph
  useEffect(() => {
    const container = cyContainerRef.current;
    if (!container) return;

    const inDeg = new Map<string, number>();
    for (const e of edges) {
      inDeg.set(e.dst_event_id, (inDeg.get(e.dst_event_id) ?? 0) + 1);
    }

    const elements: cytoscape.ElementDefinition[] = [];

    for (const ev of events) {
      const prof = profiles.get(ev.pubkey);
      const deg = inDeg.get(ev.id) ?? 0;
      const size = Math.min(44, 20 + deg * 4);
      elements.push({
        data: {
          id: ev.id,
          label: displayAuthorName(ev.pubkey, prof).slice(0, 10),
          color: pubkeyColor(ev.pubkey),
          size,
          missing: false,
        },
      });
    }

    for (const missId of missingIds) {
      elements.push({
        data: {
          id: missId,
          label: `欠損 ${shortHex(missId, 4, 2)}`,
          color: '#475569',
          size: 22,
          missing: true,
        },
      });
    }

    const edgeDedup = new Set<string>();
    for (const edge of edges) {
      if (!eventById.has(edge.src_event_id)) continue;
      const key = `${edge.src_event_id}->${edge.dst_event_id}:${edge.edge_type}`;
      if (edgeDedup.has(key)) continue;
      edgeDedup.add(key);
      elements.push({
        data: {
          id: key,
          source: edge.src_event_id,
          target: edge.dst_event_id,
          edgeType: edge.edge_type,
        },
      });
    }

    const isLight = theme === 'light';
    const cy = cytoscape({
      container,
      elements,
      style: [
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            label: 'data(label)',
            color: isLight ? '#202124' : '#e2e8f0',
            'font-size': '10px',
            'text-valign': 'bottom',
            'text-margin-y': 4,
            width: 'data(size)',
            height: 'data(size)',
            'border-width': 2,
            'border-color': isLight ? '#ffffff' : '#0b0f17',
          },
        },
        {
          selector: 'node[?missing]',
          style: {
            'background-color': isLight ? '#f1f3f4' : '#1e293b',
            'border-style': 'dashed',
            'border-color': isLight ? '#70757a' : '#94a3b8',
            'border-width': 2,
            color: isLight ? '#5f6368' : '#94a3b8',
          },
        },
        {
          selector: 'node:selected',
          style: {
            'border-color': '#1a73e8',
            'border-width': 4,
          },
        },
        {
          selector: 'edge',
          style: {
            width: 2,
            'line-color': isLight ? '#9aa0a6' : '#475569',
            'target-arrow-color': isLight ? '#9aa0a6' : '#475569',
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            opacity: 0.85,
          },
        },
        {
          selector: 'edge[edgeType = "reply"]',
          style: {
            'line-color': isLight ? '#1a73e8' : '#38bdf8',
            'target-arrow-color': isLight ? '#1a73e8' : '#38bdf8',
          },
        },
        {
          selector: 'edge[edgeType = "quote"]',
          style: {
            width: 3,
            'line-style': 'dashed',
            'line-color': '#ea8600',
            'target-arrow-color': '#ea8600',
          },
        },
      ],
      layout:
        layoutMode === 'breadthfirst'
          ? {
              name: 'breadthfirst',
              directed: true,
              padding: 24,
              spacingFactor: 1.25,
            }
          : {
              name: 'cose',
              padding: 24,
              animate: false,
            },
    });

    cy.on('tap', 'node', (evt) => {
      const nodeId = evt.target.id();
      setSelectedEventId(nodeId);
      const el = itemRefs.current.get(nodeId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    cyRef.current = cy;
    return () => {
      cy.destroy();
      cyRef.current = null;
    };
  }, [events, edges, missingIds, profiles, layoutMode, eventById, theme]);

  // Sync selection to Cytoscape
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !selectedEventId) return;
    cy.nodes().unselect();
    const target = cy.getElementById(selectedEventId);
    if (target && target.length > 0) {
      target.select();
    }
  }, [selectedEventId]);

  // Build thread tree vs chronological list
  const orderedItems = useMemo<TreeItem[]>(() => {
    // Choose primary parent per event: prefer 'reply', then 'quote', then 'root'
    const primaryParent = new Map<
      string,
      { parentId: string; edgeType: 'reply' | 'root' | 'quote' }
    >();
    const priority: Record<'reply' | 'quote' | 'root', number> = {
      reply: 3,
      quote: 2,
      root: 1,
    };

    for (const edge of edges) {
      if (edge.src_event_id === edge.dst_event_id) continue;
      const cur = primaryParent.get(edge.src_event_id);
      if (!cur || priority[edge.edge_type] > priority[cur.edgeType]) {
        primaryParent.set(edge.src_event_id, {
          parentId: edge.dst_event_id,
          edgeType: edge.edge_type,
        });
      }
    }

    const calcDelay = (ev: StoredEvent, pId: string | null): number | null => {
      if (!pId) return null;
      const parent = eventById.get(pId);
      if (!parent) return null;
      const d = ev.created_at - parent.created_at;
      return d >= 0 ? d : null;
    };

    if (viewMode === 'chrono') {
      return events.map((ev) => {
        const p = primaryParent.get(ev.id);
        return {
          event: ev,
          depth: 0,
          parentId: p?.parentId ?? null,
          edgeType: p?.edgeType ?? null,
          delaySec: calcDelay(ev, p?.parentId ?? null),
        };
      });
    }

    // Build parent -> children adjacency among present events
    const childrenMap = new Map<string, StoredEvent[]>();
    const roots: StoredEvent[] = [];

    for (const ev of events) {
      const p = primaryParent.get(ev.id);
      if (p && eventById.has(p.parentId)) {
        const list = childrenMap.get(p.parentId) ?? [];
        list.push(ev);
        childrenMap.set(p.parentId, list);
      } else {
        roots.push(ev);
      }
    }

    const out: TreeItem[] = [];
    const visited = new Set<string>();
    const dfs = (ev: StoredEvent, depth: number) => {
      if (visited.has(ev.id)) return;
      visited.add(ev.id);
      const p = primaryParent.get(ev.id);
      out.push({
        event: ev,
        depth: Math.min(depth, 6),
        parentId: p?.parentId ?? null,
        edgeType: p?.edgeType ?? null,
        delaySec: calcDelay(ev, p?.parentId ?? null),
      });
      const kids = childrenMap.get(ev.id);
      if (kids) {
        kids.sort((a, b) => a.created_at - b.created_at);
        for (const kid of kids) {
          dfs(kid, depth + 1);
        }
      }
    };

    for (const r of roots) dfs(r, 0);
    // Catch any cycles not reached from roots
    for (const ev of events) {
      if (!visited.has(ev.id)) dfs(ev, 0);
    }
    return out;
  }, [events, edges, eventById, viewMode]);

  const handleBackfill = async () => {
    setBackfilling(true);
    setBackfillMsg(null);
    try {
      const found = await onBackfillFront(missingIds, front.authorPubkeys);
      setBackfillMsg(`補完完了（欠損親 +${found} 件取得）`);
      setReloadNonce((n) => n + 1);
    } finally {
      setBackfilling(false);
    }
  };

  const b = front.breakdown;

  return (
    <div className="inspector-root">
      <div className="inspector-header">
        <div className="inspector-header-left">
          <button className="btn btn-sm" onClick={onBack}>
            <ArrowLeft size={14} /> 検索結果へ戻る
          </button>
          <div className="inspector-formula mono">
            <span className="formula-score">WarIndex: {formatScore(b.scores.E)}</span>
            <span>= M_ref({formatScore(b.m_ref)})</span>
            <span>× K_cmb({formatScore(b.k_combat)})</span>
            <span>× G_bat({formatScore(b.g_battle)})</span>
            <span>× S_dsc({formatScore(b.s_discourse)})</span>
          </div>
        </div>

        <div className="inspector-header-right">
          {backfillMsg && <span className="meta-pill pill-info">{backfillMsg}</span>}
          <button
            className="btn btn-sm btn-active"
            disabled={backfilling}
            onClick={() => void handleBackfill()}
          >
            <RefreshCw size={13} className={backfilling ? 'spin' : ''} />
            欠損親({missingIds.length})・プロフィール補完
          </button>
        </div>
      </div>

      <div className="inspector-metrics-strip">
        <span>投稿 {b.post_count}</span>
        <span>参戦 {b.author_count}人 (Keff {b.k_eff.toFixed(2)})</span>
        <span>双方向 bidir {b.bidir_pairs}</span>
        <span>非ハブ nonHub {b.non_hub_pairs}</span>
        <span>最長往復 alt {b.max_alt_depth}</span>
        <span>引用 q {b.quote_edges}</span>
        <span>実質率 {Math.round(b.rho_sub * 100)}% (中央 {Math.round(b.median_clean_len)}字)</span>
        <span className="mono">
          A:{b.scores.A} / B:{formatScore(b.scores.B)} / D:{formatScore(b.scores.D)} / E:
          {formatScore(b.scores.E)}
        </span>
      </div>

      <div className="inspector-split">
        <section className="inspector-graph-pane">
          <div className="pane-toolbar">
            <div className="pane-title">
              <Network size={14} /> 参照グラフ（実線: 返信 e / 破線橙: 引用 q / 点線枠: 欠損親）
            </div>
            <div className="segmented">
              <button
                className={`seg-btn ${layoutMode === 'breadthfirst' ? 'active' : ''}`}
                onClick={() => setLayoutMode('breadthfirst')}
              >
                階層
              </button>
              <button
                className={`seg-btn ${layoutMode === 'cose' ? 'active' : ''}`}
                onClick={() => setLayoutMode('cose')}
              >
                力学
              </button>
            </div>
          </div>
          <div ref={cyContainerRef} className="cy-canvas" />
        </section>

        <section className="inspector-thread-pane">
          <div className="pane-toolbar">
            <div className="pane-title">
              応酬ツリー ＆ 発言詳細 ({events.length} 件)
            </div>
            <div className="segmented">
              <button
                className={`seg-btn ${viewMode === 'tree' ? 'active' : ''}`}
                onClick={() => setViewMode('tree')}
              >
                <GitBranch size={12} /> 階層
              </button>
              <button
                className={`seg-btn ${viewMode === 'chrono' ? 'active' : ''}`}
                onClick={() => setViewMode('chrono')}
              >
                <List size={12} /> 時系列
              </button>
            </div>
          </div>

          <div className="thread-list">
            {orderedItems.map(({ event, depth, parentId, edgeType, delaySec }) => {
              const prof = profiles.get(event.pubkey);
              const metrics = authorMetrics.get(event.pubkey);
              const isSelected = selectedEventId === event.id;
              const parentEv = parentId ? eventById.get(parentId) : undefined;
              const urls = Array.from(new Set(event.content.match(URL_EXTRACT_REGEX) ?? []));

              return (
                <div
                  key={event.id}
                  ref={(el) => {
                    if (el) itemRefs.current.set(event.id, el);
                    else itemRefs.current.delete(event.id);
                  }}
                  className={`post-card ${isSelected ? 'selected' : ''}`}
                  style={{ marginLeft: viewMode === 'tree' ? `${depth * 18}px` : 0 }}
                  onClick={() => setSelectedEventId(event.id)}
                >
                  <div className="post-header">
                    <div className="post-author-info">
                      <span
                        className="author-dot"
                        style={{ backgroundColor: pubkeyColor(event.pubkey) }}
                      />
                      <strong className="post-author-name">
                        {displayAuthorName(event.pubkey, prof)}
                      </strong>
                      {metrics && (
                        <span className="rep-pill mono" title="著者参照格 Rep(v)">
                          Rep {metrics.rep_score.toFixed(2)}
                        </span>
                      )}
                      {delaySec !== null && (
                        <span
                          className={`delay-pill mono ${delaySec < 5 ? 'delay-instant' : ''}`}
                          title="親ポストからの返信遅延"
                        >
                          +{formatDelay(delaySec)}
                        </span>
                      )}
                      <span className="clean-len-pill mono" title="URL/URI/タグ除去後の実質文字数">
                        {event.clean_len}字
                      </span>
                    </div>

                    <div className="post-meta-right">
                      <span className="post-time mono">{formatDateTime(event.created_at)}</span>
                      <a
                        href={njumpEventUrl(event.id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ext-link"
                        onClick={(e) => e.stopPropagation()}
                        title="njump.me で元ポストを確認"
                      >
                        <ExternalLink size={12} />
                      </a>
                    </div>
                  </div>

                  {parentId && (
                    <div className="post-ref-line">
                      <span className={`ref-type-tag ref-${edgeType ?? 'reply'}`}>
                        {edgeType === 'quote' ? 'QUOTE' : edgeType === 'root' ? 'ROOT' : 'REPLY'}
                      </span>
                      {parentEv ? (
                        <button
                          className="ref-jump-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedEventId(parentEv.id);
                            itemRefs.current
                              .get(parentEv.id)
                              ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          }}
                        >
                          ↳ {displayAuthorName(parentEv.pubkey, profiles.get(parentEv.pubkey))}:{' '}
                          {parentEv.content.slice(0, 50)}
                        </button>
                      ) : (
                        <span className="ref-missing mono">
                          ↳ 欠損親 {shortHex(parentId, 8, 4)}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Strict plain-text rendering for XSS safety */}
                  <div className="post-content">{event.content}</div>

                  {urls.length > 0 && (
                    <div className="post-links">
                      {urls.slice(0, 4).map((url) => (
                        <a
                          key={url}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="safe-url-chip"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {url.slice(0, 56)}
                          {url.length > 56 ? '…' : ''}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};
