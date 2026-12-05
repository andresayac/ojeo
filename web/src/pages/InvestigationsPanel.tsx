import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bell, Play, TriangleAlert } from 'lucide-react';
import { errorText, investigations, type Investigation, type InvestigationInput, type InvestigationsPage } from '../api';
import { currentLanguage, relativeTime, t, type MessageKey } from '../i18n';
import { Link } from '../router';
import { confirmAction, ErrorText, formatUsd, Icon, Notice } from '../ui';
import { nextText, scheduleText, weekdayName } from './dashboard/SchedulePanel';

/**
 * Scheduled investigations, next to the analysis assistant: questions it
 * asks again on a schedule, with the person's permissions, and whose answers
 * go by email to the members of the team they choose; with a condition in
 * their words, only when the assistant finds that it holds. Each run is one of
 * their conversations, and spends the team's assistant budget.
 */

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
type Frequency = InvestigationInput['frequency'];

function names(people: { name: string }[]): string {
  if (people.length <= 3) return people.map((p) => p.name).join(', ');
  return t('schedule.toMore', { names: people.slice(0, 2).map((p) => p.name).join(', '), n: people.length - 2 });
}

/** How the last run went, and its answer. */
function LastRun({ item }: { item: Investigation }) {
  if (!item.last_status || !item.last_run_at) return null;
  const open = item.last_conversation && (
    <>
      {' '}
      <Link href={`/analysis?chat=${encodeURIComponent(item.last_conversation)}`}>{t('inv.openLast')}</Link>
    </>
  );
  if (item.last_status === 'failed') {
    return (
      <span className="schedule-error small">
        <Icon icon={TriangleAlert} />
        <span>
          {t(`inv.error.${item.last_error ?? 'failed'}` as MessageKey)}
          {open}
        </span>
      </span>
    );
  }
  return (
    <span className="muted small">
      {t(item.last_status === 'sent' ? 'inv.last.sent' : 'inv.last.quiet', { when: relativeTime(item.last_run_at) })}
      {open}
    </span>
  );
}

export function InvestigationsPanel({ me, question }: { me: string; question: string }) {
  const [page, setPage] = useState<InvestigationsPage | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Investigation | 'new' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const load = useCallback(
    () =>
      investigations.list().then(
        (p) => setPage(p),
        (err: unknown) => setError(errorText(err, t('app.error'))),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  if (!page) return error ? <ErrorText>{error}</ErrorText> : <p className="muted small">{t('app.loading')}</p>;

  const act = async (id: string, work: () => Promise<unknown>, said = '') => {
    setBusy(id);
    setError('');
    setNotice('');
    try {
      await work();
      setNotice(said);
      await load();
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: Investigation) => {
    if (!(await confirmAction(t('inv.deleteConfirm', { question: item.question.slice(0, 80) }), { confirm: t('schedule.delete'), danger: true }))) return;
    await act(item.id, () => investigations.remove(item.id));
  };

  if (editing) {
    return (
      <section className="stack inv-panel">
        <h3 className="subhead">{t(editing === 'new' ? 'inv.new' : 'inv.edit')}</h3>
        <InvestigationForm
          page={page}
          me={me}
          item={editing === 'new' ? null : editing}
          question={question}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            if (editing === 'new') await investigations.create(input);
            else await investigations.update(editing.id, input);
            setEditing(null);
            setNotice(t('inv.saved'));
            await load();
          }}
        />
      </section>
    );
  }

  const usable = page.mail && page.ai;
  return (
    <section className="stack inv-panel">
      <p className="muted small">{t('inv.intro', { usd: formatUsd(page.max_usd) })}</p>
      {!page.mail && (
        <Notice live={false}>
          <p>{t('inv.noMail')}</p>
        </Notice>
      )}
      {page.mail && !page.ai && (
        <Notice live={false}>
          <p>{t('inv.noAi')}</p>
        </Notice>
      )}
      {page.items.length === 0 ? (
        <p className="muted small">{t('inv.none')}</p>
      ) : (
        <ul className="schedule-list">
          {page.items.map((item) => (
            <li key={item.id} className={item.paused ? 'paused' : undefined}>
              <div className="stack-tight">
                <span className="strong inv-question">{item.question}</span>
                <span className="muted small">
                  {scheduleText(item)} · {t('schedule.to', { names: names(item.recipients) })}
                </span>
                {item.alert_when && (
                  <span className="muted small schedule-alert">
                    <Icon icon={Bell} />
                    <span>{t('inv.onlyWhen', { when: item.alert_when })}</span>
                  </span>
                )}
                <span className="muted small">
                  {item.paused ? t('schedule.paused') : item.next_run_at ? t('schedule.next', { when: nextText(item.next_run_at, page.time_zone) }) : ''}
                </span>
                <LastRun item={item} />
              </div>
              <div className="row schedule-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy !== null || item.paused || !usable}
                  onClick={() => void act(item.id, () => investigations.run(item.id), t('inv.running'))}
                >
                  <Icon icon={Play} />
                  {t('inv.run')}
                </button>
                <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => setEditing(item)}>
                  {t('schedule.edit')}
                </button>
                <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => void act(item.id, () => investigations.update(item.id, { paused: !item.paused }))}>
                  {t(item.paused ? 'schedule.resume' : 'schedule.pause')}
                </button>
                <button type="button" className="btn btn-small btn-danger" disabled={busy !== null} onClick={() => void remove(item)}>
                  {t('schedule.delete')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ErrorText small>{error}</ErrorText>
      {notice && (
        <Notice tone="good" onClose={() => setNotice('')}>
          <p>{notice}</p>
        </Notice>
      )}
      {usable && page.items.length < page.max_per_person && (
        <div>
          <button type="button" className="btn" onClick={() => setEditing('new')}>
            {t('inv.add')}
          </button>
        </div>
      )}
    </section>
  );
}

function InvestigationForm(props: {
  page: InvestigationsPage;
  me: string;
  item: Investigation | null;
  /** The question of the conversation on screen, to start a new one from. */
  question: string;
  onCancel: () => void;
  onSave: (input: InvestigationInput) => Promise<void>;
}) {
  const { page, item, me } = props;
  const [question, setQuestion] = useState(item?.question ?? props.question);
  const [onlyWhen, setOnlyWhen] = useState(Boolean(item?.alert_when));
  const [share, setShare] = useState(item?.share ?? false);
  const [when, setWhen] = useState(item?.alert_when ?? '');
  const [frequency, setFrequency] = useState<Frequency>(item?.frequency ?? 'weekly');
  const [weekday, setWeekday] = useState(item?.weekday ?? 1);
  const [monthDay, setMonthDay] = useState(item?.month_day ?? 1);
  const [hour, setHour] = useState(item?.hour ?? 8);
  const [recipients, setRecipients] = useState<Set<string>>(() => new Set(item ? item.recipients.map((r) => r.email) : page.audience.some((m) => m.email === me) ? [me] : []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = (email: string) => {
    const next = new Set(recipients);
    if (next.has(email)) next.delete(email);
    else next.add(email);
    setRecipients(next);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!question.trim()) return setError(t('inv.form.noQuestion'));
    if (onlyWhen && !when.trim()) return setError(t('inv.form.noWhen'));
    if (!recipients.size) return setError(t('schedule.form.noRecipients'));
    setBusy(true);
    setError('');
    try {
      await props.onSave({
        question: question.trim(),
        alert_when: onlyWhen ? when.trim() : null,
        share,
        frequency,
        weekday: frequency === 'weekly' ? weekday : null,
        month_day: frequency === 'monthly' ? monthDay : null,
        hour,
        recipients: [...recipients],
        // The assistant answers, and the emails speak, in the language of the interface.
        language: currentLanguage(),
      });
    } catch (err) {
      setError(errorText(err, t('app.error')));
      setBusy(false);
    }
  };

  return (
    <form className="stack schedule-form" onSubmit={(e) => void submit(e)}>
      <label className="field">
        <span>{t('inv.form.question')}</span>
        <textarea rows={3} maxLength={2000} value={question} onChange={(e) => setQuestion(e.target.value)} />
      </label>
      <span className="muted small hint">{t('inv.form.questionHint')}</span>
      <label className="check">
        <input type="checkbox" checked={onlyWhen} onChange={(e) => setOnlyWhen(e.target.checked)} />
        {t('inv.form.onlyWhen')}
      </label>
      {onlyWhen && (
        <div className="stack-tight share-embed">
          <label className="field">
            <span>{t('inv.form.when')}</span>
            <textarea rows={2} maxLength={500} value={when} placeholder={t('inv.form.whenPlaceholder')} onChange={(e) => setWhen(e.target.value)} />
          </label>
          <span className="muted small hint">{t('inv.form.whenHint')}</span>
        </div>
      )}
      <label className="field">
        <span>{t('schedule.form.frequency')}</span>
        <select value={frequency} onChange={(e) => setFrequency(e.target.value as Frequency)}>
          <option value="daily">{t('schedule.frequency.daily')}</option>
          <option value="weekdays">{t('schedule.frequency.weekdays')}</option>
          <option value="weekly">{t('schedule.frequency.weekly')}</option>
          <option value="monthly">{t('schedule.frequency.monthly')}</option>
        </select>
      </label>
      <div className="row">
        {frequency === 'weekly' && (
          <label className="field grow">
            <span>{t('schedule.form.weekday')}</span>
            <select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAYS.map((d) => (
                <option key={d} value={d}>
                  {weekdayName(d)}
                </option>
              ))}
            </select>
          </label>
        )}
        {frequency === 'monthly' && (
          <label className="field grow">
            <span>{t('schedule.form.monthDay')}</span>
            <select value={monthDay} onChange={(e) => setMonthDay(Number(e.target.value))}>
              {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field grow">
          <span>{t('schedule.form.hour')}</span>
          <select value={hour} onChange={(e) => setHour(Number(e.target.value))}>
            {Array.from({ length: 24 }, (_, h) => h).map((h) => (
              <option key={h} value={h}>
                {pad(h)}:00
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted small hint">{t('schedule.form.timeZone', { zone: page.time_zone })}</p>
      <fieldset className="stack-tight">
        <legend>{t('inv.form.recipients')}</legend>
        <div className="schedule-people">
          {page.audience.map((m) => (
            <label key={m.email} className="check">
              <input type="checkbox" checked={recipients.has(m.email)} onChange={() => toggle(m.email)} />
              <span>
                {m.name} <span className="muted small">{m.email === me ? t('schedule.form.you') : m.email}</span>
              </span>
            </label>
          ))}
        </div>
        <span className="muted small">{t('inv.form.recipientsHint')}</span>
      </fieldset>
      <div className="stack-tight">
        <label className="check">
          <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />
          {t('inv.form.share')}
        </label>
        <span className="muted small hint">{t('inv.form.shareHint')}</span>
      </div>
      <p className="muted small hint">{t('inv.form.cost', { usd: formatUsd(page.max_usd) })}</p>
      <ErrorText small>{error}</ErrorText>
      <div className="row end">
        <button type="button" className="btn" onClick={props.onCancel} disabled={busy}>
          {t('schedule.form.cancel')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t('schedule.form.saving') : t(item ? 'schedule.form.save' : 'inv.form.create')}
        </button>
      </div>
    </form>
  );
}
