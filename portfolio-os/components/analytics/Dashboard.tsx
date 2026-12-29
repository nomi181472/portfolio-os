'use client';

import type { Summary, SeriesPoint } from '@/lib/analytics/singleton';
import { logoutAction } from '@/app/analytics/actions';
import { useDashboardData } from '@/hooks/analytics/useDashboardData';
import { useLivePresence } from '@/hooks/analytics/useLivePresence';

import { LivePresenceCard } from './panels/LivePresenceCard';
import { KpiGrid } from './panels/KpiGrid';
import { TimeSeriesPanel } from './panels/TimeSeriesPanel';
import { DistributionGrid } from './panels/DistributionGrid';
import { ActivityHeatmap } from './panels/ActivityHeatmap';
import { WebVitalsTable } from './panels/WebVitalsTable';

import { BarChart } from './charts/BarChart';
import styles from './Analytics.module.css';

interface DashboardProps {
  initialSummary: Summary;
  initialTimeseries: SeriesPoint[];
  initialHourlyTimeseries?: SeriesPoint[];
  deployments: { id: string; firstSeenAt: number }[];
  adminEmail: string;
}

export function AnalyticsDashboard({
  initialSummary,
  initialTimeseries,
  initialHourlyTimeseries = [],
  deployments,
  adminEmail,
}: DashboardProps) {
  const {
    summary,
    timeseries,
    hourlyTimeseries,
    selectedRange,
    selectedDeployment,
    isPending,
    handleRangeOrDeploymentChange,
  } = useDashboardData(initialSummary, initialTimeseries, initialHourlyTimeseries, deployments);

  const { activeCount, activeSections } = useLivePresence(initialSummary.live);

  function formatDuration(ms: number) {
    if (!ms || ms <= 0) return '0s';
    const total = Math.round(ms / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  }

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <LivePresenceCard activeCount={activeCount} activeSections={activeSections} />
        <div className={styles.headerRight}>
          <span className={styles.adminEmail}>{adminEmail}</span>
          <form action={logoutAction}>
            <button type="submit" className={styles.signOutBtn}>
              Sign out
            </button>
          </form>
        </div>
      </header>

      <div className={styles.filterBar}>
        <div className={styles.rangeRow} role="group" aria-label="Time range filter">
          <span className={`${styles.filterLabel} ${styles.rangeLabel}`}>Range:</span>
          {(['24h', '7d', '30d', 'all'] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => handleRangeOrDeploymentChange(r, selectedDeployment)}
              disabled={isPending}
              aria-pressed={selectedRange === r}
              className={`${styles.rangeBtn} ${selectedRange === r ? styles.rangeBtnActive : ''}`}
            >
              {r === '24h' ? '24 Hours' : r === '7d' ? '7 Days' : r === '30d' ? '30 Days' : 'All Time'}
            </button>
          ))}
        </div>
        <div className={styles.depRow}>
          <label htmlFor="analytics-deployment" className={styles.filterLabel}>
            Deployment:
          </label>
          <select
            id="analytics-deployment"
            value={selectedDeployment}
            onChange={(e) => handleRangeOrDeploymentChange(selectedRange, e.target.value)}
            className={styles.select}
          >
            {deployments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.id} ({new Date(d.firstSeenAt).toLocaleDateString()})
              </option>
            ))}
          </select>
        </div>
      </div>

      <KpiGrid kpis={summary.kpis} />
      <TimeSeriesPanel timeseries={timeseries} />

      <div className={styles.chartGrid}>
        <section className={styles.panelCard}>
          <BarChart
            title="Section Engagement (Views & Time)"
            data={summary.sections.map((s) => ({
              key: `${s.section} (~${formatDuration(s.avgMs)})`,
              value: s.views,
            }))}
            maxItems={8}
            emptyLabel="No section impressions recorded yet"
          />
        </section>
        <section className={styles.panelCard}>
          <BarChart
            title="Top Click Targets"
            data={summary.targets}
            maxItems={8}
            emptyLabel="No interactive clicks recorded yet"
          />
        </section>
      </div>

      <DistributionGrid devices={summary.devices} browsers={summary.browsers} countries={summary.countries} />
      <ActivityHeatmap hourlyTimeseries={hourlyTimeseries} />

      <div className={styles.chartGrid}>
        <section className={styles.panelCard}>
          <BarChart
            title="Scroll Depth Reached"
            data={summary.scroll.map((sc) => ({ key: `${sc.bucket}% Depth`, value: sc.count }))}
            emptyLabel="No scroll events recorded yet"
          />
        </section>
        <section className={styles.panelCard}>
          <BarChart
            title="Traffic Sources (Referrers)"
            data={summary.referrers.length > 0 ? summary.referrers : summary.referrerHosts}
            emptyLabel="Direct visits / No external referrers"
          />
        </section>
      </div>

      <WebVitalsTable sections={summary.sections} />
    </div>
  );
}
