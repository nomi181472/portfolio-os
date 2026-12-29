'use client';

import styles from './SkillLensGauge.module.css';

interface SkillLensGaugeProps {
  data: Record<string, unknown>;
  /** When true, renders a slightly more compact single-row variant */
  compact?: boolean;
}

function parseScore(val: unknown): { score: string; pct: number } {
  const str = String(val ?? '').trim();
  const parts = str.split('/').map((s) => parseFloat(s.trim()));
  const num = parts[0];
  const den = parts[1];
  if (typeof num === 'number' && typeof den === 'number' && !isNaN(num) && !isNaN(den) && den > 0) {
    return { score: `${num}/${den}`, pct: Math.min(100, Math.max(0, (num / den) * 100)) };
  }
  const parsed = parseFloat(str);
  if (!isNaN(parsed)) {
    return { score: `${parsed}`, pct: Math.min(100, Math.max(0, (parsed / 10) * 100)) };
  }
  return { score: str, pct: 100 };
}

export function SkillLensGauge({ data, compact = false }: SkillLensGaugeProps) {
  const gaugeClass = compact ? `${styles.gauge} ${styles.compact}` : styles.gauge;

  // 1. Frameworks & Runtimes: Tri-Modal Velocity (Agentic, AI-Assisted, Independent)
  if (data.agentic && data.aiAssisted && data.independent) {
    const agentic = parseScore(data.agentic);
    const ai = parseScore(data.aiAssisted);
    const indep = parseScore(data.independent);

    return (
      <div className={gaugeClass}>
        <div className={styles.metric}>
          <span className={styles.emoji} title="Autonomous Agentic Development" aria-hidden="true">🤖</span>
          <span className={styles.labelAgentic}>Agentic</span>
          <span className={styles.score}>{agentic.score}</span>
          <span className={styles.track} aria-hidden="true">
            <span className={`${styles.fill} ${styles.fillAgentic}`} style={{ width: `${agentic.pct}%` }} />
          </span>
        </div>

        <span className={styles.divider} aria-hidden="true">│</span>

        <div className={styles.metric}>
          <span className={styles.emoji} title="AI-Assisted Copilot Velocity" aria-hidden="true">⚡</span>
          <span className={styles.labelCopilot}>Copilot</span>
          <span className={styles.score}>{ai.score}</span>
          <span className={styles.track} aria-hidden="true">
            <span className={`${styles.fill} ${styles.fillCopilot}`} style={{ width: `${ai.pct}%` }} />
          </span>
        </div>

        <span className={styles.divider} aria-hidden="true">│</span>

        <div className={styles.metric}>
          <span className={styles.emoji} title="Independent / Zero-AI First Principles" aria-hidden="true">👤</span>
          <span className={styles.labelNative}>Native</span>
          <span className={styles.score}>{indep.score}</span>
          <span className={styles.track} aria-hidden="true">
            <span className={`${styles.fill} ${styles.fillNative}`} style={{ width: `${indep.pct}%` }} />
          </span>
        </div>
      </div>
    );
  }

  // 2. Languages: Dual Literacy (Reading & Writing)
  if (data.reading && data.writing) {
    const reading = parseScore(data.reading);
    const writing = parseScore(data.writing);

    return (
      <div className={gaugeClass}>
        <div className={styles.metricWide}>
          <span className={styles.emoji} aria-hidden="true">📖</span>
          <span className={styles.labelQuiet}>Read</span>
          <span className={styles.scoreSuccess}>{reading.score}</span>
          <span className={styles.trackWide} aria-hidden="true">
            <span className={`${styles.fill} ${styles.fillNative}`} style={{ width: `${reading.pct}%` }} />
          </span>
        </div>

        <span className={styles.divider} aria-hidden="true">│</span>

        <div className={styles.metricWide}>
          <span className={styles.emoji} aria-hidden="true">✍️</span>
          <span className={styles.labelQuiet}>Write</span>
          <span className={styles.scoreSignal}>{writing.score}</span>
          <span className={styles.trackWide} aria-hidden="true">
            <span className={`${styles.fill} ${styles.fillSignal}`} style={{ width: `${writing.pct}%` }} />
          </span>
        </div>
      </div>
    );
  }

  // 3. Databases & Storage: Architectural Balance (Design & Support)
  if (data.design && data.support) {
    return (
      <div className={`${styles.gauge} ${styles.toneBalance}`}>
        <span className={styles.metric}>
          <span className={styles.emoji} aria-hidden="true">📐</span>
          <span className={styles.toneDesign}>Design: {String(data.design)}</span>
        </span>
        <span className={styles.divider} aria-hidden="true">·</span>
        <span className={styles.metric}>
          <span className={styles.emoji} aria-hidden="true">🛠️</span>
          <span className={styles.toneSupport}>Support: {String(data.support)}</span>
        </span>
      </div>
    );
  }

  // 4. DevOps & Containers: Operational Scale (Handling)
  if (data.handling) {
    return (
      <div className={`${styles.gauge} ${styles.toneSky}`}>
        <span className={styles.emoji} aria-hidden="true">☸️</span>
        <span>Fleet Handling: {String(data.handling)}</span>
      </div>
    );
  }

  // 5. Message Brokers & Event Streams: Signal Throughput (Proficiency)
  if (data.proficiency) {
    return (
      <div className={`${styles.gauge} ${styles.toneSignal}`}>
        <span className={styles.emoji} aria-hidden="true">📡</span>
        <span>Stream Pub/Sub: {String(data.proficiency)} ★</span>
      </div>
    );
  }

  // 6. AI/ML & Deep Learning Runtimes: Neural Acceleration Level
  if (data.level) {
    return (
      <div className={`${styles.gauge} ${styles.toneRose}`}>
        <span className={styles.emoji} aria-hidden="true">🧠</span>
        <span>Neural Inference: {String(data.level)}</span>
      </div>
    );
  }

  return null;
}
