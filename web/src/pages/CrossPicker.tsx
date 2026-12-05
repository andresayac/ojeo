import { useState } from 'react';
import { GitMerge } from 'lucide-react';
import { errorText, type Crossed } from '../api';
import { t } from '../i18n';
import { ErrorText, Icon, Popover } from '../ui';

/** An earlier investigation offered to build on: one of the person's own, or one shared in the team. */
export interface CrossChoice {
  id: string;
  title: string;
  /** Whose it is, when it is not the person's. */
  owner?: string | undefined;
}

/** Earlier investigations an analysis may build on at most (the server's MAX_CROSSED). */
export const MAX_CROSSED = 5;

/**
 * "Cross-reference": choose earlier investigations, the person's own or the
 * team's shared ones, for the analysis to build on. Their evidence comes into
 * it and the assistant hears what they found.
 */
export function CrossPicker(props: {
  mine: CrossChoice[];
  team: CrossChoice[];
  /** Already built on: not offered again. */
  crossed: Crossed[];
  /** The analysis on screen, left out. */
  current: string | null;
  onCross: (ids: string[]) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const taken = new Set([...props.crossed.map((c) => c.id), ...(props.current ? [props.current] : [])]);
  const mine = props.mine.filter((c) => !taken.has(c.id));
  const team = props.team.filter((c) => !taken.has(c.id) && !mine.some((m) => m.id === c.id));
  const room = MAX_CROSSED - props.crossed.length;
  if (!mine.length && !team.length) return null;
  const toggle = (id: string) => setChosen((now) => (now.includes(id) ? now.filter((x) => x !== id) : now.length < room ? [...now, id] : now));
  const list = (title: string, items: CrossChoice[]) =>
    items.length > 0 && (
      <fieldset className="cross-list">
        <legend className="menu-label">{title}</legend>
        {items.slice(0, 20).map((c) => (
          <label key={c.id} className="cross-item">
            <input type="checkbox" checked={chosen.includes(c.id)} disabled={!chosen.includes(c.id) && chosen.length >= room} onChange={() => toggle(c.id)} />
            <span className="ellipsis">{c.title}</span>
            {c.owner && <span className="muted small">{c.owner}</span>}
          </label>
        ))}
      </fieldset>
    );
  return (
    <Popover
      role="dialog"
      panelClass="menu cross-menu"
      label={
        <>
          <Icon icon={GitMerge} />
          <span className="btn-label">{t('ana.cross')}</span>
        </>
      }
      title={t('ana.cross.hint')}
      // Named by its word, as seen; the longer hint is its tooltip.
      ariaLabel={null}
    >
      {(close) => (
        <div className="stack-tight">
          <p className="muted small">{t('ana.cross.intro', { n: room })}</p>
          {list(t('ana.cross.mine'), mine)}
          {list(t('ana.cross.team'), team)}
          <ErrorText small>{error}</ErrorText>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy || chosen.length === 0}
            onClick={() => {
              setBusy(true);
              setError('');
              props.onCross(chosen).then(
                () => {
                  setBusy(false);
                  setChosen([]);
                  close();
                },
                (err: unknown) => {
                  setBusy(false);
                  setError(errorText(err, t('app.error')));
                },
              );
            }}
          >
            {t('ana.cross.go', { n: chosen.length })}
          </button>
        </div>
      )}
    </Popover>
  );
}
