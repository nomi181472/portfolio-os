'use client';

import styles from '../Analytics.module.css';

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '0s';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

interface KpiGridProps {
  kpis: {
    uniqueVisitors: number;
    pageViews: number;
    sessions: number;
    returningPercent: number;
    avgSessionDurationMs: number;
    clicks: number;
    resumeDownloads: number;
  };
}

export function KpiGrid({ kpis }: KpiGridProps) {
  return (
    <div className={styles.kpiGrid}>
      <div className={styles.kpiCard}>
        <div className={styles.kpiLabel}>Unique Visitors</div>
        <div className={`${styles.kpiValue} ${styles.kpiValueSignal}`}>
          {kpis.uniqueVisitors.toLocaleString()}
        </div>
        <div className={styles.kpiHint}>HLL sketch estimation</div>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiLabel}>Page Views</div>
        <div className={styles.kpiValue}>{kpis.pageViews.toLocaleString()}</div>
        <div className={styles.kpiHint}>
          {(kpis.pageViews / Math.max(1, kpis.sessions)).toFixed(1)} views / session
        </div>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiLabel}>Sessions</div>
        <div className={styles.kpiValue}>{kpis.sessions.toLocaleString()}</div>
        <div className={styles.kpiHint}>{kpis.returningPercent}% returning</div>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiLabel}>Avg Duration</div>
        <div className={styles.kpiValue}>{formatDuration(kpis.avgSessionDurationMs)}</div>
        <div className={styles.kpiHint}>Active dwell time</div>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiLabel}>Clicks & Interactions</div>
        <div className={styles.kpiValue}>{kpis.clicks.toLocaleString()}</div>
        <div className={styles.kpiHint}>{kpis.resumeDownloads} resume downloads</div>
      </div>
    </div>
  );
}
