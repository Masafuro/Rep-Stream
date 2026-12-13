import React, { useEffect, useMemo, useRef, useState } from 'react';
import cytoscape, { type Core as CyCore } from 'cytoscape';
import type { FrontSummary, StoredEdge, StoredEvent, StoredProfile } from '../core/types';
import type { ComposeTarget } from '../nostr/publisher';
import {
  displayAuthorHandle,
  displayAuthorName,
  formatDateTime,
  njumpEventUrl,
  pubkeyColor,
  shortHex,
  tokenizeNostrMentions,
} from '../utils/format';

interface ThreadReaderProps {
  front: FrontSummary;
  profiles: Map<string, StoredProfile>;
  theme: 'light' | 'dark';
  optimisticUpdates?: Array<{ event: StoredEvent; edges: StoredEdge[] }>;
  onLoadThread: (
    eventIds: string[],
    reloadFromDb?: boolean,
  ) => Promise<{ events: StoredEvent[]; edges: StoredEdge[] }>;
  onBack: () => void;
  onBackfillFront: (eventIds: string[], pubkeys: string[]) => Promise<number>;
  onComposeTarget: (target: ComposeTarget) => void;
}

interface TreeItem {
  event: StoredEvent;
  depth: number;
  parentId: string | null;
  edgeType: 'reply' | 'root' | 'quote' | null;
}

const URL_EXTRACT_REGEX = /https?:\/\/[^\s<>()]+/gi;

export const ThreadReader: React.FC<ThreadReaderProps> = ({
  front,
  profiles,
  theme,
  optimisticUpdates = [],
  onLoadThread,
  onBack,
  onBackfillFront,
  onComposeTarget,
}) => {
  const [loadedEvents, setLoadedEvents] = useState<StoredEvent[]>([]);
  const [loadedEdges, setLoadedEdges] = useState<StoredEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [showGraph, setShowGraph] = useState(false);
  const [viewMode, setViewMode] = useState<'tree' | 'chrono'>('tree');
  const [backfilling, setBackfilling] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const cyContainerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<CyCore | null>(null);
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const loadThreadRef = useRef(onLoadThread);
  loadThreadRef.current = onLoadThread;

  // Stable key so background recomputes with identical eventIds never reset loading
  const eventIdsKey = front.eventIds.join(',');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await loadThreadRef.current(front.eventIds, reloadNonce > 0);
        if (!cancelled) {
          setLoadedEvents(res.events);
          setLoadedEdges(res.edges);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '読み込みに失敗しました');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [eventIdsKey, reloadNonce]);

  // Merge newly published local events/edges that touch this thread immediately
  const { events, edges } = useMemo(() => {
    const evMap = new Map<string, StoredEvent>();
    for (const ev of loadedEvents) evMap.set(ev.id, ev);
    const edgeMap = new Map<string, StoredEdge>();
    for (const ed of loadedEdges) edgeMap.set(ed.key, ed);

    if (optimisticUpdates.length > 0) {
      const knownIds = new Set<string>([...front.eventIds, ...evMap.keys()]);
      for (const item of optimisticUpdates) {
        const touchesThread = item.edges.some(
          (ed) => knownIds.has(ed.dst_event_id) || knownIds.has(ed.src_event_id),
        );
        if (touchesThread) {
          evMap.set(item.event.id, item.event);
          knownIds.add(item.event.id);
          for (const ed of item.edges) {
            edgeMap.set(ed.key, ed);
          }
        }
      }
    }

    const mergedEvents = Array.from(evMap.values()).sort((a, b) => a.created_at - b.created_at);
    return { events: mergedEvents, edges: Array.from(edgeMap.values()) };
  }, [loadedEvents, loadedEdges, optimisticUpdates, front.eventIds]);

  const eventById = useMemo(() => {
    const map = new Map<string, StoredEvent>();
    for (const ev of events) map.set(ev.id, ev);
    return map;
  }, [events]);

  const resolveThreadRoot = (event: StoredEvent): { rootEventId?: string; rootPubkey?: string } => {
    const rootEdge = edges.find((ed) => ed.src_event_id === event.id && ed.edge_type === 'root');
    if (rootEdge) {
      const rootEv = eventById.get(rootEdge.dst_event_id);
      return {
        rootEventId: rootEdge.dst_event_id,
        rootPubkey: rootEv?.pubkey ?? rootEdge.dst_pubkey ?? undefined,
      };
    }
    const parentEdge = edges.find((ed) => ed.src_event_id === event.id && ed.edge_type === 'reply');
    if (parentEdge) {
      const parentEv = eventById.get(parentEdge.dst_event_id);
      return {
        rootEventId: parentEdge.dst_event_id,
        rootPubkey: parentEv?.pubkey ?? parentEdge.dst_pubkey ?? undefined,
      };
    }
    return { rootEventId: event.id, rootPubkey: event.pubkey };
  };

  const missingIds = useMemo(() => {
    const missing = new Set<string>();
    for (const edge of edges) {
      if (!eventById.has(edge.dst_event_id)) missing.add(edge.dst_event_id);
    }
    return Array.from(missing);
  }, [edges, eventById]);

  // Optional Cytoscape reference graph (only mounted when toggled open)
  useEffect(() => {
    if (!showGraph) return;
    const container = cyContainerRef.current;
    if (!container) return;

    const inDeg = new Map<string, number>();
    for (const e of edges) {
      inDeg.set(e.dst_event_id, (inDeg.get(e.dst_event_id) ?? 0) + 1);
    }

    const elements: cytoscape.ElementDefinition[] = [];
    for (const ev of events) {
      const deg = inDeg.get(ev.id) ?? 0;
      elements.push({
        data: {
          id: ev.id,
          label: displayAuthorName(ev.pubkey, profiles.get(ev.pubkey)).slice(0, 10),
          color: pubkeyColor(ev.pubkey),
          size: Math.min(36, 16 + deg * 4),
          missing: false,
        },
      });
    }
    for (const missId of missingIds) {
      elements.push({
        data: {
          id: missId,
          label: `未取得`,
          color: '#9aa0a6',
          size: 16,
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
            color: isLight ? '#222222' : '#e8eaed',
            'font-size': '10px',
            'text-valign': 'bottom',
            'text-margin-y': 4,
            width: 'data(size)',
            height: 'data(size)',
            'border-width': 2,
            'border-color': isLight ? '#ffffff' : '#202124',
          },
        },
        {
          selector: 'node[?missing]',
          style: {
            'background-color': isLight ? '#f1f3f4' : '#303134',
            'border-style': 'dashed',
            'border-color': '#9aa0a6',
          },
        },
        {
          selector: 'edge',
          style: {
            width: 1.5,
            'line-color': isLight ? '#9aa0a6' : '#5f6368',
            'target-arrow-color': isLight ? '#9aa0a6' : '#5f6368',
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
          },
        },
        {
          selector: 'edge[edgeType = "quote"]',
          style: {
            width: 2.5,
            'line-style': 'dashed',
            'line-color': '#d97706',
            'target-arrow-color': '#d97706',
          },
        },
      ],
      layout: {
        name: 'breadthfirst',
        directed: true,
        padding: 18,
        spacingFactor: 1.2,
      },
    });

    cy.on('tap', 'node', (evt) => {
      const nodeId = evt.target.id();
      setSelectedEventId(nodeId);
      itemRefs.current.get(nodeId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    cyRef.current = cy;
    return () => {
      cy.destroy();
      cyRef.current = null;
    };
  }, [showGraph, events, edges, missingIds, profiles, theme, eventById]);

  const orderedItems = useMemo<TreeItem[]>(() => {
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

    if (viewMode === 'chrono') {
      return events.map((ev) => {
        const p = primaryParent.get(ev.id);
        return {
          event: ev,
          depth: 0,
          parentId: p?.parentId ?? null,
          edgeType: p?.edgeType ?? null,
        };
      });
    }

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
        depth: Math.min(depth, 5),
        parentId: p?.parentId ?? null,
        edgeType: p?.edgeType ?? null,
      });
      const kids = childrenMap.get(ev.id);
      if (kids) {
        kids.sort((a, b) => a.created_at - b.created_at);
        for (const kid of kids) dfs(kid, depth + 1);
      }
    };

    for (const r of roots) dfs(r, 0);
    for (const ev of events) {
      if (!visited.has(ev.id)) dfs(ev, 0);
    }
    return out;
  }, [events, edges, eventById, viewMode]);

  const handleBackfill = async () => {
    setBackfilling(true);
    try {
      await onBackfillFront(missingIds, front.authorPubkeys);
      setReloadNonce((n) => n + 1);
    } finally {
      setBackfilling(false);
    }
  };

  return (
    <div className="reader-column">
      <div className="reader-topbar">
        <button className="inline-action-link" onClick={onBack}>
          ← 検索結果に戻る
        </button>

        <div className="reader-actions">
          <button
            className={`filter-link ${viewMode === 'tree' ? 'active' : ''}`}
            onClick={() => setViewMode('tree')}
          >
            階層
          </button>
          <button
            className={`filter-link ${viewMode === 'chrono' ? 'active' : ''}`}
            onClick={() => setViewMode('chrono')}
          >
            時系列
          </button>
          <span className="filter-divider">|</span>
          <button
            className={`filter-link ${showGraph ? 'active' : ''}`}
            onClick={() => setShowGraph((v) => !v)}
          >
            {showGraph ? '構造グラフを閉じる' : '構造グラフを見る'}
          </button>
          {missingIds.length > 0 && (
            <>
              <span className="filter-divider">|</span>
              <button
                className="inline-action-link"
                disabled={backfilling}
                onClick={() => void handleBackfill()}
              >
                {backfilling ? '補完中...' : `未取得の親を補完 (${missingIds.length})`}
              </button>
            </>
          )}
        </div>
      </div>

      {showGraph && (
        <div className="reader-graph-box">
          <div className="reader-graph-caption">
            実線: 返信 / 破線: 引用 / 点線枠: 未取得（ノードクリックで該当発言へ移動）
          </div>
          <div ref={cyContainerRef} className="reader-cy-canvas" />
        </div>
      )}

      <div className="reader-thread">
        {loadError ? (
          <p className="serp-empty-sub">読み込みエラー: {loadError}</p>
        ) : loading && orderedItems.length === 0 ? (
          <p className="serp-empty-sub">スレッドを読み込んでいます...</p>
        ) : orderedItems.length === 0 ? (
          <p className="serp-empty-sub">表示できる投稿が見つかりませんでした。</p>
        ) : null}
        {orderedItems.map(({ event, depth, parentId, edgeType }) => {
          const prof = profiles.get(event.pubkey);
          const handle = displayAuthorHandle(event.pubkey, prof);
          const parentEv = parentId ? eventById.get(parentId) : undefined;
          const urls = Array.from(new Set(event.content.match(URL_EXTRACT_REGEX) ?? []));
          const isSelected = selectedEventId === event.id;
          const bodySegments = tokenizeNostrMentions(event.content, profiles);

          return (
            <article
              key={event.id}
              ref={(el) => {
                if (el) itemRefs.current.set(event.id, el as HTMLDivElement);
                else itemRefs.current.delete(event.id);
              }}
              className={`reader-post ${isSelected ? 'selected' : ''}`}
              style={{ marginLeft: viewMode === 'tree' ? `${depth * 22}px` : 0 }}
              onClick={() => setSelectedEventId(event.id)}
            >
              <div className="reader-post-head">
                <span className="reader-author">
                  {displayAuthorName(event.pubkey, prof)}
                </span>
                {handle && <span className="reader-author-handle">{handle}</span>}
                <span className="reader-time">{formatDateTime(event.created_at)}</span>
                <span className="reader-post-actions">
                  <button
                    type="button"
                    className="reader-action-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rootInfo = resolveThreadRoot(event);
                      onComposeTarget({
                        mode: 'reply',
                        event,
                        ...rootInfo,
                      });
                    }}
                  >
                    返信
                  </button>
                  <button
                    type="button"
                    className="reader-action-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onComposeTarget({
                        mode: 'quote',
                        event,
                      });
                    }}
                  >
                    引用
                  </button>
                  <a
                    href={njumpEventUrl(event.id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="reader-ext"
                    onClick={(e) => e.stopPropagation()}
                  >
                    原文 ↗
                  </a>
                </span>
              </div>

              {parentId && (
                <div className="reader-reply-to">
                  {edgeType === 'quote' ? '引用: ' : '返信先: '}
                  {parentEv ? (
                    <button
                      className="reader-jump"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedEventId(parentEv.id);
                        itemRefs.current
                          .get(parentEv.id)
                          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      }}
                    >
                      {displayAuthorName(parentEv.pubkey, profiles.get(parentEv.pubkey))}「
                      {parentEv.content.replace(/\s+/g, ' ').slice(0, 48)}」
                    </button>
                  ) : (
                    <span className="mono">{shortHex(parentId, 6, 4)} (未取得)</span>
                  )}
                </div>
              )}

              <div className="reader-body">
                {bodySegments.map((seg, idx) =>
                  seg.type === 'mention' ? (
                    <span key={idx} className="nostr-mention">
                      {seg.text}
                    </span>
                  ) : (
                    <React.Fragment key={idx}>{seg.text}</React.Fragment>
                  ),
                )}
              </div>

              {urls.length > 0 && (
                <div className="reader-links">
                  {urls.slice(0, 4).map((url) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="reader-url"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {url.slice(0, 64)}
                      {url.length > 64 ? '…' : ''}
                    </a>
                  ))}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
};
