import Link from 'next/link';
import { StatusBadge, SourceBadge, OrganisationBadge, DepthBadge } from '../Badges';
import { SkillLensGauge } from '@/components/skills/SkillLensGauge';
import { PeriodPulse } from '../PeriodPulse';
import { formatPeriod, formatDuration, formatDate, humanise } from '@/lib/format';
import { CATEGORIES } from '@/lib/categories';
import { MetaphorMark } from '@/components/metaphors/MetaphorMark';
import { CopyEntityButton } from '../CopyEntityButton';
import type { ResolvedEntity } from '@/types/portfolio';
import styles from './EntityHeader.module.css';

export function EntityHeader({ entity }: { entity: ResolvedEntity }) {
  const data = entity.data as Record<string, unknown>;
  const category = CATEGORIES[entity.kind];
  const period = formatPeriod(entity.data.period);
  const duration = formatDuration(entity.data.period);
  const stamped =
    period ||
    ('date' in data && data.date ? formatDate(String(data.date)) : '') ||
    ('issued' in data && data.issued ? formatDate(String(data.issued)) : '');
  const periodLine = stamped ? `${stamped}${duration ? ` · ${duration}` : ''}` : '';

  const verificationLink = Array.isArray(data.links)
    ? (data.links as Array<{ type?: string; url?: string; label?: string }>).find((l) => l.type === 'verification')
    : null;

  const logoMedia = entity.data.media?.find((m) => m.url.includes('logo'));

  return (
    <header className={styles.header}>
      <p className={`meta ${styles.category}`}>{category.singular}</p>
      <div className={styles.titleRow}>
        {logoMedia ? (
          <div className={styles.logoBox}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={logoMedia.url}
              alt={`${entity.data.name} logo`}
              className={styles.logoImg}
            />
          </div>
        ) : null}
        <h1 className={`heading ${styles.heading}`}>{entity.data.name}</h1>
        {entity.kind === 'skills' && 'depth' in data && data.depth ? (
          <DepthBadge depth={String(data.depth)} />
        ) : null}
      </div>

      {('organisation' in data && data.organisation) ||
      ('institution' in data && data.institution) ||
      ('venue' in data && data.venue) ||
      ('context' in data && data.context) ||
      ('location' in data && data.location) ? (
        <p className={`label ${styles.contextLabel}`}>
          {[
            'organisation' in data && data.organisation ? String(data.organisation) : null,
            'institution' in data && data.institution ? String(data.institution) : null,
            'venue' in data && data.venue ? String(data.venue) : null,
            'context' in data && data.context ? String(data.context) : null,
            'location' in data && data.location ? String(data.location) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      ) : null}

      {'authors' in data && Array.isArray(data.authors) && data.authors.length ? (
        <p className={`meta ${styles.authors}`}>
          {(data.authors as string[]).join(' · ')}
        </p>
      ) : null}
      {'citation' in data && data.citation ? (
        <p className={`meta ${styles.citation}`}>
          {String(data.citation)}
        </p>
      ) : null}
      {'tagline' in data && data.tagline ? (
        <p className={`lead ${styles.lead}`}>{String(data.tagline)}</p>
      ) : entity.data.summary ? (
        <p className={`lead ${styles.lead}`}>{entity.data.summary}</p>
      ) : null}

      <div className={styles.metaRow}>
        <StatusBadge status={entity.data.status} />
        {entity.data.primaryAction ? (
          <a
            href={entity.data.primaryAction.url}
            target="_blank"
            rel="noreferrer"
            className={`control ${styles.primaryLink}`}
          >
            {entity.data.primaryAction.label}
          </a>
        ) : null}
        {'organisation' in data && data.organisation && (entity.kind === 'products' || entity.kind === 'projects') ? (
          <OrganisationBadge organisation={String(data.organisation)} />
        ) : null}
        {'state' in data && data.state ? (
          <span className="badge" data-state={String(data.state)}>
            {humanise(String(data.state))}
          </span>
        ) : null}
        <SourceBadge source={data.source as never} />
        {periodLine ? <PeriodPulse text={periodLine} className="meta" repeat /> : null}

        {entity.kind === 'education' ? (
          <>
            {'degree' in data && data.degree ? (
              <span className={`badge ${styles.monoBadge}`}>
                Degree: {String(data.degree)}
              </span>
            ) : null}
            {'field' in data && data.field ? (
              <span className={`badge ${styles.monoBadge}`}>
                Field: {String(data.field)}
              </span>
            ) : null}
            {'specialisation' in data && data.specialisation ? (
              <span className={`badge ${styles.monoBadge}`}>
                Specialisation: {String(data.specialisation)}
              </span>
            ) : null}
            {verificationLink ? (
              <a
                href={verificationLink.url}
                target="_blank"
                rel="noreferrer"
                className={`badge ${styles.verifiedBadge}`}
              >
                <span aria-hidden="true">✓</span> {verificationLink.label || 'Officially Verified'} ↗
              </a>
            ) : null}
          </>
        ) : null}

        {entity.kind === 'skills' ? <SkillLensGauge data={data} /> : null}
        <CopyEntityButton entityData={data} name={entity.data.name} />
      </div>

      {entity.data.technologies.length ? (
        <p className={`row__tech ${styles.techRow}`}>
          {entity.data.technologies.map((tech) => (
            <span key={tech} className="tech">{tech}</span>
          ))}
        </p>
      ) : null}

      {entity.kind === 'experience' && entity.relations.some((r) => r.kind === 'products' || r.kind === 'projects') ? (
        <section className={styles.deliverablesBox}>
          <h2 className={`label ${styles.deliverablesHeading}`}>
            <span>Master Deliverables (Products & Projects)</span>
          </h2>
          <div className={styles.deliverablesGrid}>
            {entity.relations
              .filter((r) => r.kind === 'products' || r.kind === 'projects')
              .map((item) => {
                const itemCat = CATEGORIES[item.kind];
                return (
                  <Link
                    key={`${item.kind}:${item.id}`}
                    href={item.href}
                    className={styles.deliverableCard}
                  >
                    <span className={styles.deliverableIcon}>
                      <MetaphorMark name={itemCat.mark} size={20} />
                    </span>
                    <div>
                      <span className={`title ${styles.deliverableTitle}`}>
                        {(item.name.split('—')[0] ?? item.name).trim()}
                      </span>
                      <span className={`meta ${styles.deliverableMeta}`}>
                        {itemCat.singular} · View technical record →
                      </span>
                    </div>
                  </Link>
                );
              })}
          </div>
        </section>
      ) : null}

      {entity.kind === 'education' && entity.relations.some((r) => r.kind === 'publications' || r.kind === 'research' || r.kind === 'projects') ? (
        <section className={styles.deliverablesBox}>
          <h2 className={`label ${styles.deliverablesHeading}`}>
            <span>Academic Research, Capstones & Publications</span>
          </h2>
          <div className={styles.deliverablesGrid}>
            {entity.relations
              .filter((r) => r.kind === 'publications' || r.kind === 'research' || r.kind === 'projects')
              .map((item) => {
                const itemCat = CATEGORIES[item.kind];
                return (
                  <Link
                    key={`${item.kind}:${item.id}`}
                    href={item.href}
                    className={styles.deliverableCard}
                  >
                    <span className={styles.deliverableIcon}>
                      <MetaphorMark name={itemCat.mark} size={20} />
                    </span>
                    <div>
                      <span className={`title ${styles.deliverableTitle}`}>
                        {(item.name.split('—')[0] ?? item.name).trim()}
                      </span>
                      <span className={`meta ${styles.deliverableMeta}`}>
                        {itemCat.singular} · View academic record →
                      </span>
                    </div>
                  </Link>
                );
              })}
          </div>
        </section>
      ) : null}
    </header>
  );
}
