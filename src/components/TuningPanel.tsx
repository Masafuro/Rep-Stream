import React from 'react';
import { RotateCcw } from 'lucide-react';
import { DEFAULT_MATH_PARAMS, type MathParams } from '../core/types';

interface TuningPanelProps {
  params: MathParams;
  onChange: (next: MathParams) => void;
}

export const TuningPanel: React.FC<TuningPanelProps> = ({ params, onChange }) => {
  const update = <K extends keyof MathParams>(key: K, value: MathParams[K]) => {
    onChange({ ...params, [key]: value });
  };

  return (
    <div className="tuning-panel">
      <div className="tuning-header">
        <div>
          <span className="tuning-title">数理チューニング・パネル</span>
          <span className="tuning-hint">
            スライダー変更で Web Worker が即座に全戦線を再スコア化（順位変動をリアルタイム比較）
          </span>
        </div>
        <div className="tuning-presets">
          <button
            className="btn btn-xs"
            onClick={() => update('sub_threshold', 15)}
            title="日本語の鋭い短文応酬を拾いやすくするプリセット (15文字)"
          >
            JP短文 (15字)
          </button>
          <button
            className="btn btn-xs"
            onClick={() => update('sub_threshold', 35)}
            title="v0.2 仕様デフォルトの実質文字閾値 (35文字)"
          >
            標準 (35字)
          </button>
          <button
            className="btn btn-xs"
            onClick={() => onChange({ ...DEFAULT_MATH_PARAMS })}
          >
            <RotateCcw size={12} /> リセット
          </button>
        </div>
      </div>

      <div className="tuning-grid">
        <label className="slider-item">
          <div className="slider-label">
            <span>β（引用倍率）</span>
            <span className="mono">{params.beta.toFixed(1)}</span>
          </div>
          <input
            type="range"
            min={0.5}
            max={6.0}
            step={0.1}
            value={params.beta}
            onChange={(e) => update('beta', parseFloat(e.target.value))}
          />
          <span className="slider-desc">返信に対する引用(q)の重み</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>γ_b（双方向応酬）</span>
            <span className="mono">{params.gamma_b.toFixed(1)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={4.0}
            step={0.1}
            value={params.gamma_b}
            onChange={(e) => update('gamma_b', parseFloat(e.target.value))}
          />
          <span className="slider-desc">A↔B 相互反撃の重み（スター型リンチ抑制）</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>γ_h（非ハブ残存）</span>
            <span className="mono">{params.gamma_h.toFixed(1)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={3.0}
            step={0.1}
            value={params.gamma_h}
            onChange={(e) => update('gamma_h', parseFloat(e.target.value))}
          />
          <span className="slider-desc">最多投稿者（AI窓口等）抜きで残る他者間応酬</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>γ_q（戦線内引用拡大）</span>
            <span className="mono">{params.gamma_q.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={2.0}
            step={0.05}
            value={params.gamma_q}
            onChange={(e) => update('gamma_q', parseFloat(e.target.value))}
          />
          <span className="slider-desc">引用エッジによる外部戦線拡大ボーナス</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>sub_threshold（実質文字閾値）</span>
            <span className="mono">{params.sub_threshold}字</span>
          </div>
          <input
            type="range"
            min={5}
            max={100}
            step={1}
            value={params.sub_threshold}
            onChange={(e) => update('sub_threshold', parseInt(e.target.value, 10))}
          />
          <span className="slider-desc">URL/URI/タグ除去後の最小実質文字数</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>α_s（実質率べき乗）</span>
            <span className="mono">{params.alpha_s.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={3.0}
            step={0.05}
            value={params.alpha_s}
            onChange={(e) => update('alpha_s', parseFloat(e.target.value))}
          />
          <span className="slider-desc">GIF・絵文字連打スレッドの抑制強度</span>
        </label>

        <label className="slider-item">
          <div className="slider-label">
            <span>α_k（参戦人数べき乗）</span>
            <span className="mono">{params.alpha_k.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0.2}
            max={2.0}
            step={0.05}
            value={params.alpha_k}
            onChange={(e) => update('alpha_k', parseFloat(e.target.value))}
          />
          <span className="slider-desc">(Keff - 1)^α_k の伸長カーブ</span>
        </label>

        <div className="toggle-group">
          <label className="toggle-item">
            <input
              type="checkbox"
              checked={params.bot_damp}
              onChange={(e) => update('bot_damp', e.target.checked)}
            />
            <div>
              <div className="toggle-title">bot_damp（ボット構造減衰）</div>
              <div className="slider-desc">即レス(&lt;5s)＆低クラスタリング著者の Rep を減衰</div>
            </div>
          </label>

          <label className="toggle-item">
            <input
              type="checkbox"
              checked={params.quote_merge}
              onChange={(e) => update('quote_merge', e.target.checked)}
            />
            <div>
              <div className="toggle-title">quote_merge（引用で戦線結合）</div>
              <div className="slider-desc">OFF で引用による巨大クラスタ癒着の挙動を比較</div>
            </div>
          </label>
        </div>
      </div>
    </div>
  );
};
