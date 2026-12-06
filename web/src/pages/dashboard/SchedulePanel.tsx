import { useEffect, useState, type FormEvent } from 'react';
import { Bell, Mail, TriangleAlert } from 'lucide-react';
import { api, errorText, installationExtras, isApiError, type DashboardSchedules, type Frequency, type Schedule, type ScheduleInput } from '../../api';
import { currentLanguage, relativeTime, t, type MessageKey } from '../../i18n';
import { confirmAction, ErrorText, Icon, Notice } from '../../ui';
import { AlertFields, checkText, conditionOf, conditionText, draftOf, type AlertKind } from './AlertFields';

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];

/** "Monday" in the interface's language (1 January 2024 was a Monday). */
export function weekdayName(day: number): string {
  return new Intl.DateTimeFormat(currentLanguage(), { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, day)));
}

/** "Every Monday at 08:00". */
export function scheduleText(s: Pick<Schedule, 'frequency' | 'weekday' | 'month_day' | 'hour'>): string {
  if (s.frequency === 'hourly') return t('schedule.when.hourly');
  const at = `${pad(s.hour)}:00`;
  if (s.frequency === 'weekly') return t('schedule.when.weekly', { day: weekdayName(s.weekday ?? 1), at });
  if (s.frequency === 'monthly') return t('schedule.when.monthly', { day: s.month_day ?? 1, at });
  return t(s.frequency === 'weekdays' ? 'schedule.when.weekdays' : 'schedule.when.daily', { at });
}

/** Addresses typed in a box: separated by commas, semicolons, spaces or lines. */
const addresses = (text: string) => text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);

function names(people: { name: string }[]): string {
  if (people.length <= 3) return people.map((p) => p.name).join(', ');
  return t('schedule.toMore', { names: people.slice(0, 2).map((p) => p.name).join(', '), n: people.length - 2 });
}

export function nextText(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat(currentLanguage(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone }).format(new Date(iso));
}

/** What goes with a delivery's email: the dashboard as PDF, its data as CSV (or in a plugin's format). */
function attachedText(s: Pick<Schedule, 'attach_pdf' | 'attach_csv' | 'data_format'>): string {
  const format = s.data_format && s.data_format !== 'csv' ? (installationExtras().formats.find((f) => f.id === s.data_format)?.title ?? s.data_format) : null;
  if (format && s.attach_csv) return t(s.attach_pdf ? 'schedule.withPdfData' : 'schedule.withData', { format });
  if (s.attach_pdf && s.attach_csv) return t('schedule.withPdfCsv');
  if (s.attach_pdf) return t('schedule.withPdf');
  return s.attach_csv ? t('schedule.withCsv') : '';
}

/** What an alert's last check found: that it holds (with the warning sign), that it does not, or nothing yet. */
function AlertState({ s, page }: { s: Schedule & { condition: NonNullable<Schedule['condition']> }; page: DashboardSchedules }) {
  const alert = s.alert;
  const now = alert?.check && alert.check.holds !== null ? ` · ${checkText(s.condition, alert.check, page.sources)}` : '';
  return (
    <>
      {alert?.state === 'firing' ? (
        <span className="schedule-error small">
          <Icon icon={TriangleAlert} />
          {t('alert.state.firing', { when: alert.since ? relativeTime(alert.since) : '' })}
          {now}
        </span>
      ) : (
        <span className="muted small">
          {t(alert?.state === 'ok' ? 'alert.state.ok' : 'alert.state.unchecked')}
          {alert?.state === 'ok' && now}
        </span>
      )}
      {alert?.sent_at && <span className="muted small">{t('alert.lastSent', { when: relativeTime(alert.sent_at) })}</span>}
    </>
  );
}

/**
 * Scheduled delivery by email, in the share tab: the dashboard's deliveries
 * and alerts (when, to whom, how the last one went) and a form to add or
 * change one. The published version goes out, read as whoever scheduled it, to
 * members who can see it; an alert only when its condition calls for it.
 * Hidden from people who cannot schedule it.
 */
export function SchedulePanel({ name, published, me }: { name: string; published: boolean; me: string }) {
  const [page, setPage] = useState<DashboardSchedules | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Schedule | 'new' | 'alert' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'good' | 'warn' } | null>(null);

  const load = () =>
    api
      .schedules(name)
      .then((p) => {
        setPage(p);
        setHidden(false);
      })
      .catch((err: unknown) => {
        if (isApiError(err, 403)) setHidden(true);
        else setError(errorText(err, t('app.error')));
      });

  useEffect(() => {
    let alive = true;
    api
      .schedules(name)
      .then((p) => alive && setPage(p))
      .catch((err: unknown) => {
        if (!alive) return;
        if (isApiError(err, 403)) setHidden(true);
        else setError(errorText(err, t('app.error')));
      });
    return () => {
      alive = false;
    };
    // Published again: who it can go to may have changed.
  }, [name, published]);

  if (hidden) return null;
  if (!page) {
    return (
      <section className="schedule-panel stack">
        <h3 className="subhead">{t('schedule.title')}</h3>
        {error ? <ErrorText>{error}</ErrorText> : <p className="muted small">{t('app.loading')}</p>}
      </section>
    );
  }

  /** Runs an action on a delivery; what it returns, if anything, is said to the person. */
  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    setError('');
    setNotice(null);
    try {
      const said = await work();
      if (said && typeof said === 'object' && 'text' in said) setNotice(said as { text: string; tone: 'good' | 'warn' });
      await load();
    } catch (err) {
      setError(errorText(err, t('app.error')));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (s: Schedule) => {
    const asked = s.condition ? t('alert.deleteConfirm', { what: conditionText(s.condition, page.sources, s.alert?.check?.limit) }) : t('schedule.deleteConfirm', { when: scheduleText(s) });
    if (!(await confirmAction(asked, { confirm: t('schedule.delete'), danger: true }))) return;
    await act(s.id, () => api.deleteSchedule(s.id));
  };

  if (editing) {
    const fresh = editing === 'new' || editing === 'alert';
    return (
      <section className="schedule-panel stack">
        <h3 className="subhead">{t(editing === 'alert' ? 'alert.new' : editing === 'new' ? 'schedule.new' : 'schedule.edit')}</h3>
        <ScheduleForm
          name={name}
          page={page}
          me={me}
          schedule={fresh ? null : editing}
          kind={editing === 'alert' ? 'threshold' : fresh ? 'always' : (editing.condition?.kind ?? 'always')}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            if (fresh) await api.createSchedule(name, input);
            else await api.updateSchedule(editing.id, input);
            setEditing(null);
            setNotice({ text: t(input.condition ? 'alert.saved' : 'schedule.saved'), tone: 'good' });
            await load();
          }}
        />
      </section>
    );
  }

  const period = (s: Schedule) => {
    const date = page.filters.find((f) => f.type === 'date_range');
    if (!date || date.type !== 'date_range') return '';
    const preset = typeof s.filters[date.name] === 'string' ? (s.filters[date.name] as string) : date.default;
    return t(`filter.${preset}` as MessageKey);
  };

  return (
    <section className="schedule-panel stack">
      <h3 className="subhead">{t('schedule.title')}</h3>
      <p className="muted small">{t('schedule.intro')}</p>
      {!page.mail && (
        <Notice live={false}>
          <p>{t('schedule.noMail')}</p>
        </Notice>
      )}
      {page.mail && !page.published && <p className="muted small">{t('schedule.unpublished')}</p>}
      {page.schedules.length > 0 && (
        <ul className="schedule-list">
          {page.schedules.map((s) => (
            <li key={s.id} className={s.paused ? 'paused' : undefined}>
              <div className="stack-tight">
                {s.condition ? (
                  <span className="strong schedule-alert">
                    <Icon icon={Bell} />
                    <span>
                      {conditionText(s.condition, page.sources, s.alert?.check?.limit)}
                      <span className="muted">
                        {' '}
                        · {scheduleText(s)}
                        {period(s) && ` · ${period(s)}`}
                      </span>
                    </span>
                  </span>
                ) : (
                  <span className="strong">
                    {scheduleText(s)}
                    {period(s) && <span className="muted"> · {period(s)}</span>}
                  </span>
                )}
                <span className="muted small">
                  {t('schedule.to', { names: names([...s.recipients, ...s.outside.map((o) => ({ name: o.email }))]) })}
                  {attachedText(s) && ` · ${attachedText(s)}`}
                </span>
                {s.condition && <AlertState s={{ ...s, condition: s.condition }} page={page} />}
                <span className="muted small">
                  {s.paused
                    ? t('schedule.paused')
                    : s.next_run_at
                      ? t(s.condition ? 'alert.nextCheck' : 'schedule.next', { when: nextText(s.next_run_at, page.time_zone) })
                      : ''}
                  {!s.mine && ` · ${t('schedule.by', { name: s.created_by })}`}
                </span>
                {!s.condition && s.last_status === 'sent' && s.last_run_at && <span className="muted small">{t('schedule.lastSent', { when: relativeTime(s.last_run_at) })}</span>}
                {s.outside.some((o) => !o.allowed) && (
                  <span className="schedule-error small">
                    <Icon icon={TriangleAlert} />
                    {t('schedule.outsideBlocked', { list: s.outside.filter((o) => !o.allowed).map((o) => o.email).join(', ') })}
                  </span>
                )}
                {/* A delivery that went out may still say what was missing (the PDF, some data). */}
                {s.last_status !== null && s.last_error && (
                  <span className="schedule-error small">
                    <Icon icon={TriangleAlert} />
                    {t(`schedule.error.${s.last_error}` as MessageKey)}
                  </span>
                )}
              </div>
              <div className="row schedule-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy !== null || !page.mail}
                  onClick={() =>
                    void act(s.id, async () =>
                      (await api.testSchedule(s.id)).pdf_failed ? { text: t('schedule.testSentNoPdf'), tone: 'warn' } : { text: t('schedule.testSent'), tone: 'good' },
                    )
                  }
                >
                  <Icon icon={Mail} />
                  {t('schedule.test')}
                </button>
                {s.can_change && (
                  <>
                    <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => setEditing(s)}>
                      {t('schedule.edit')}
                    </button>
                    <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => void act(s.id, () => api.updateSchedule(s.id, { paused: !s.paused }))}>
                      {t(s.paused ? 'schedule.resume' : 'schedule.pause')}
                    </button>
                    <button type="button" className="btn btn-small btn-danger" disabled={busy !== null} onClick={() => void remove(s)}>
                      {t('schedule.delete')}
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <ErrorText small>{error}</ErrorText>
      {notice && (
        <Notice tone={notice.tone} onClose={() => setNotice(null)}>
          <p>{notice.text}</p>
        </Notice>
      )}
      {page.can_create && (
        <div className="row">
          <button type="button" className="btn" onClick={() => setEditing('new')}>
            {t('schedule.add')}
          </button>
          {page.sources.length > 0 && (
            <button type="button" className="btn" onClick={() => setEditing('alert')}>
              <Icon icon={Bell} />
              {t('alert.add')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function ScheduleForm(props: {
  name: string;
  page: DashboardSchedules;
  me: string;
  schedule: Schedule | null;
  kind: AlertKind | 'always';
  onCancel: () => void;
  onSave: (input: ScheduleInput) => Promise<void>;
}) {
  const { page, schedule, me } = props;
  const [kind, setKind] = useState<AlertKind | 'always'>(props.kind);
  const [draft, setDraft] = useState(() => draftOf(schedule?.condition ?? null, page));
  // A new alert is checked every hour to start with.
  const [frequency, setFrequency] = useState<Frequency>(schedule?.frequency ?? (props.kind === 'always' ? 'weekly' : 'hourly'));
  const [weekday, setWeekday] = useState(schedule?.weekday ?? 1);
  const [monthDay, setMonthDay] = useState(schedule?.month_day ?? 1);
  const [hour, setHour] = useState(schedule?.hour ?? 8);
  const dateFilters = page.filters.filter((f): f is Extract<DashboardSchedules['filters'][number], { type: 'date_range' }> => f.type === 'date_range');
  const [periods, setPeriods] = useState<Record<string, string>>(() =>
    Object.fromEntries(dateFilters.map((f) => [f.name, typeof schedule?.filters[f.name] === 'string' ? (schedule.filters[f.name] as string) : f.default])),
  );
  const [recipients, setRecipients] = useState<Set<string>>(() => new Set(schedule ? schedule.recipients.map((r) => r.email) : page.audience.some((m) => m.email === me) ? [me] : []));
  const [outside, setOutside] = useState(() => (schedule?.outside ?? []).map((o) => o.email).join(', '));
  // Shown where the organization approves domains, or to take out addresses a delivery still has.
  const outsideField = page.outside_domains.length > 0 || (schedule?.outside.length ?? 0) > 0;
  const [csv, setCsv] = useState(schedule?.attach_csv ?? false);
  // The data in CSV, or a format a plugin adds (Excel).
  const formats = installationExtras().formats;
  const [dataFormat, setDataFormat] = useState(schedule?.data_format ?? 'csv');
  const [pdf, setPdf] = useState(schedule?.attach_pdf ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const condition = kind === 'always' ? null : conditionOf(kind, draft, page);
  // List filters the delivery had (set through the API) stay as they were.
  const kept = Object.fromEntries(Object.entries(schedule?.filters ?? {}).filter(([k]) => !dateFilters.some((f) => f.name === k)));
  const filters = { ...kept, ...periods };

  /** Only an alert is checked every hour: a delivery that stops being one goes back to once a week. */
  const chooseKind = (next: AlertKind | 'always') => {
    setKind(next);
    if (next === 'always' && frequency === 'hourly') setFrequency('weekly');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const guests = outsideField ? addresses(outside) : [];
    if (kind !== 'always' && !condition) {
      setError(t('alert.incomplete'));
      return;
    }
    if (!recipients.size && !guests.length) {
      setError(t('schedule.form.noRecipients'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await props.onSave({
        frequency,
        weekday: frequency === 'weekly' ? weekday : null,
        month_day: frequency === 'monthly' ? monthDay : null,
        hour: frequency === 'hourly' ? 0 : hour,
        filters,
        recipients: [...recipients, ...guests],
        attach_csv: csv,
        ...(formats.length || dataFormat !== 'csv' ? { data_format: dataFormat } : {}),
        attach_pdf: pdf,
        condition,
      });
    } catch (err) {
      setError(errorText(err, t('app.error')));
      setBusy(false);
    }
  };

  const toggle = (email: string) => {
    const next = new Set(recipients);
    if (next.has(email)) next.delete(email);
    else next.add(email);
    setRecipients(next);
  };

  return (
    <form className="stack schedule-form" onSubmit={(e) => void submit(e)}>
      {page.sources.length > 0 && (
        <fieldset className="stack-tight">
          <legend>{t('schedule.kind')}</legend>
          {(['always', 'threshold', 'match'] as const).map((k) => (
            <label key={k} className="check">
              <input type="radio" name="schedule-kind" checked={kind === k} onChange={() => chooseKind(k)} />
              {t(`schedule.kind.${k}`)}
            </label>
          ))}
        </fieldset>
      )}
      {kind !== 'always' && <AlertFields name={props.name} page={page} kind={kind} draft={draft} filters={filters} onChange={setDraft} />}
      <label className="field">
        <span>{t(kind === 'always' ? 'schedule.form.frequency' : 'alert.frequency')}</span>
        <select value={frequency} onChange={(e) => setFrequency(e.target.value as Frequency)}>
          {kind !== 'always' && <option value="hourly">{t('schedule.frequency.hourly')}</option>}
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
        {frequency !== 'hourly' && (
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
        )}
      </div>
      <p className="muted small hint">{t(frequency === 'hourly' ? 'alert.hourlyHint' : 'schedule.form.timeZone', { zone: page.time_zone })}</p>
      {dateFilters.map((f) => (
        <label key={f.name} className="field">
          <span>{f.label}</span>
          <select value={periods[f.name]} onChange={(e) => setPeriods({ ...periods, [f.name]: e.target.value })}>
            {page.presets.map((p) => (
              <option key={p} value={p}>
                {t(`filter.${p}` as MessageKey)}
              </option>
            ))}
          </select>
        </label>
      ))}
      <fieldset className="stack-tight">
        <legend>{t('schedule.form.recipients')}</legend>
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
        <span className="muted small">{t('schedule.form.recipientsHint')}</span>
      </fieldset>
      {outsideField ? (
        <div className="stack-tight">
          <label className="field">
            <span>{t('schedule.form.outside')}</span>
            <textarea
              rows={2}
              value={outside}
              onChange={(e) => setOutside(e.target.value)}
              placeholder={t('schedule.form.outsidePlaceholder', { domain: page.outside_domains[0] ?? 'example.com' })}
            />
          </label>
          <span className="muted small hint">
            {page.outside_domains.length ? t('schedule.form.outsideHint', { domains: page.outside_domains.join(', ') }) : t('schedule.form.outsideOff')}
          </span>
        </div>
      ) : (
        <p className="muted small hint">{t('schedule.form.outsideOff')}</p>
      )}
      <div className="stack-tight">
        {/* Where no PDF can be made, a delivery that has it can still drop it. */}
        <label className="check">
          <input type="checkbox" checked={pdf} disabled={!page.pdf && !pdf} onChange={(e) => setPdf(e.target.checked)} />
          {t('schedule.form.pdf')}
        </label>
        <span className="muted small hint">{page.pdf ? t('schedule.form.pdfHint') : t('schedule.form.pdfOff')}</span>
      </div>
      {formats.length ? (
        <div className="row">
          <label className="check">
            <input type="checkbox" checked={csv} onChange={(e) => setCsv(e.target.checked)} />
            {t('schedule.form.data')}
          </label>
          <select value={dataFormat} disabled={!csv} onChange={(e) => setDataFormat(e.target.value)} aria-label={t('schedule.form.dataFormat')}>
            <option value="csv">CSV</option>
            {formats.map((f) => (
              <option key={f.id} value={f.id}>
                {f.title}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <label className="check">
          <input type="checkbox" checked={csv} onChange={(e) => setCsv(e.target.checked)} />
          {t('schedule.form.csv')}
        </label>
      )}
      <ErrorText small>{error}</ErrorText>
      <div className="row end">
        <button type="button" className="btn" onClick={props.onCancel} disabled={busy}>
          {t('schedule.form.cancel')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t('schedule.form.saving') : t(schedule ? 'schedule.form.save' : kind === 'always' ? 'schedule.form.create' : 'alert.create')}
        </button>
      </div>
    </form>
  );
}
