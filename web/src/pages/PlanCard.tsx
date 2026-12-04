import { memo } from 'react';
import type { Plan, Proposal } from '../api';
import { TriangleAlert } from 'lucide-react';
import { t } from '../i18n';
import { Icon } from '../ui';

/**
 * The assistant's plan for a new dashboard, in plain words: where the data
 * comes from, what it counts, the filters and blocks, what it did not find and
 * what it assumed. The queries stay folded unless someone asks to see them.
 */
/** Drawn again only when its plan changes. */
export const PlanCard = memo(function PlanCard({ plan, compact = false }: { plan: Plan; compact?: boolean }) {
  const body = (
    <div className="plan-body">
      <section className="plan-section" aria-label={t('plan.sources')}>
        <h3>{t('plan.sources')}</h3>
        <ul className="plan-sources">
          {plan.sources.map((s, i) => (
            <li key={`${i}:${s.dataset}`}>
              <div className="row">
                <code>{s.dataset}</code>
                {s.status === 'new' ? (
                  <span className="tag accent">{t('plan.source.new')}</span>
                ) : s.certified ? (
                  <span className="tag good">{t('plan.source.certified')}</span>
                ) : (
                  <span className="tag">{t('plan.source.saved')}</span>
                )}
              </div>
              <p>{s.counts}</p>
              <p className="muted small">{s.reads}</p>
              {s.sql && (
                <details className="plan-sql">
                  <summary>{t('plan.showQuery')}</summary>
                  <pre>{s.sql}</pre>
                </details>
              )}
            </li>
          ))}
        </ul>
      </section>

      {plan.measures.length > 0 && (
        <section className="plan-section" aria-label={t('plan.measures')}>
          <h3>{t('plan.measures')}</h3>
          <dl className="plan-measures">
            {plan.measures.map((m, i) => (
              <div key={`${i}:${m.name}`}>
                <dt>{m.name}</dt>
                <dd>{m.definition}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      <section className="plan-section" aria-label={t('plan.filters')}>
        <h3>{t('plan.filters')}</h3>
        {plan.filters.length ? (
          <div className="chips">
            {plan.filters.map((f, i) => (
              <span key={`${i}:${f.label}`} className="tag">
                {f.label}
                {f.default ? ` · ${f.default}` : ''}
              </span>
            ))}
          </div>
        ) : (
          <p className="muted small">{t('plan.noFilters')}</p>
        )}
      </section>

      <section className="plan-section" aria-label={t('plan.blocks')}>
        <h3>{t('plan.blocks')}</h3>
        <ol className="plan-blocks">
          {plan.blocks.map((b, i) => (
            <li key={`${i}:${b.name}`}>
              <strong>{b.name}</strong> <span className="muted">{b.shows}</span>
            </li>
          ))}
        </ol>
      </section>

      {plan.not_found.length > 0 && (
        <section className="plan-section plan-missing" aria-label={t('plan.notFound')}>
          <h3>
            <Icon icon={TriangleAlert} />
            {t('plan.notFound')}
          </h3>
          <ul>
            {plan.not_found.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}

      {plan.assumptions.length > 0 && (
        <section className="plan-section" aria-label={t('plan.assumptions')}>
          <h3>{t('plan.assumptions')}</h3>
          <ul>
            {plan.assumptions.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}

      {plan.questions.length > 0 && (
        <section className="plan-section plan-questions" aria-label={t('plan.questions')}>
          <h3>{t('plan.questions')}</h3>
          <ul>
            {plan.questions.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
          {!compact && <p className="muted small">{t('plan.questionsHint')}</p>}
        </section>
      )}
    </div>
  );

  if (compact) {
    return (
      <details className="plan-card compact">
        <summary>
          <span className="muted small">{t('plan.label')}</span> <strong>{plan.title}</strong>
        </summary>
        <p>{plan.summary}</p>
        {body}
      </details>
    );
  }
  return (
    <article className="plan-card">
      <header className="stack-tight">
        <span className="muted small">{t('plan.label')}</span>
        <h2 className="plan-title">{plan.title}</h2>
        <p>{plan.summary}</p>
      </header>
      {body}
    </article>
  );
});

/** Dashboards the team's data supports; the person picks one. */
export const ProposalList = memo(function ProposalList(props: { proposals: Proposal[]; chosen?: number | null; onChoose?: (i: number) => void }) {
  return (
    <ul className="proposal-list" role={props.onChoose ? 'radiogroup' : undefined} aria-label={t('wizard.proposals')}>
      {props.proposals.map((p, i) => {
        const content = (
          <>
            <strong>{p.title}</strong>
            <span>{p.pitch}</span>
            <span className="muted small">{t('wizard.proposalUses', { list: p.uses.join(', ') })}</span>
          </>
        );
        return (
          <li key={`${i}:${p.title}`}>
            {props.onChoose ? (
              <button type="button" role="radio" aria-checked={props.chosen === i} className="choice" onClick={() => props.onChoose?.(i)}>
                {content}
              </button>
            ) : (
              <div className="choice static">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
});
