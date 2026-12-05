import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AlertCondition, DashboardSchedules, FigureRef, Schedule } from '../../../web/src/api';
import { t } from '../../../web/src/i18n';
import { SchedulePanel } from '../../../web/src/pages/dashboard/SchedulePanel';
import { Fail, fakeServer } from '../fake-server';

/** Deliveries by email in the share tab: scheduling one, alerts, and what each says about itself. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const schedule = (over: Partial<Schedule> = {}): Schedule => ({
  id: '00000000-0000-4000-8000-000000000001',
  frequency: 'weekly',
  weekday: 1,
  month_day: null,
  hour: 8,
  filters: { period: 'last_7_days' },
  attach_csv: true,
  attach_pdf: false,
  paused: false,
  recipients: [
    { email: 'ana@demo.com', name: 'Ana' },
    { email: 'luis@demo.com', name: 'Luis' },
  ],
  outside: [],
  created_by: 'Ana',
  mine: true,
  can_change: true,
  next_run_at: '2026-12-07T07:00:00Z',
  last_run_at: null,
  last_status: null,
  last_error: null,
  condition: null,
  alert: null,
  ...over,
});

const salesFigure: FigureRef = { source: 'sales', column: 'sales', aggregate: 'sum', label: 'Sales', format: 'num', order: null };

const page = (over: Partial<DashboardSchedules> = {}): DashboardSchedules => ({
  mail: true,
  pdf: true,
  published: true,
  time_zone: 'Europe/Madrid',
  can_create: true,
  audience: [
    { email: 'ana@demo.com', name: 'Ana' },
    { email: 'luis@demo.com', name: 'Luis' },
    { email: 'rosa@demo.com', name: 'Rosa' },
  ],
  filters: [{ name: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }],
  presets: ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month', 'this_year'],
  outside_domains: [],
  figures: [salesFigure],
  sources: [
    { name: 'sales', label: 'sales' },
    { name: 'billing', label: 'Billing' },
  ],
  schedules: [],
  ...over,
});

const show = () => render(<SchedulePanel name="sales" published me="ana@demo.com" />);

describe('SchedulePanel', () => {
  it('is not shown to people who cannot schedule the dashboard', async () => {
    const server = fakeServer({ 'GET /api/dashboards/sales/schedules': () => new Fail(403, 'Only people who edit "sales" schedule its delivery.', 'schedule.forbidden') });
    const { container } = show();
    await waitFor(() => expect(server.to('GET /api/dashboards/sales/schedules')).toHaveLength(1));
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });

  it('says email is not set up, and offers nothing to schedule', async () => {
    fakeServer({ 'GET /api/dashboards/sales/schedules': () => page({ mail: false, can_create: false }) });
    show();
    await screen.findByText(t('schedule.noMail'));
    expect(screen.queryByRole('button', { name: t('schedule.add') })).toBeNull();
  });

  it('schedules a delivery: when, the period, who gets it, the PDF and the CSV', async () => {
    let current = page();
    const server = fakeServer({
      'GET /api/dashboards/sales/schedules': () => current,
      'POST /api/dashboards/sales/schedules': () => {
        current = page({ schedules: [schedule({ attach_pdf: true })] });
        return current.schedules[0];
      },
    });
    show();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('schedule.add') }));
    // Weekly on Monday at 8:00 to start with, for the person scheduling it.
    expect((screen.getByRole('combobox', { name: t('schedule.form.frequency') }) as HTMLSelectElement).value).toBe('weekly');
    expect((screen.getByRole('checkbox', { name: /Ana/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(t('schedule.form.timeZone', { zone: 'Europe/Madrid' }))).toBeTruthy();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), 'last_7_days');
    await user.click(screen.getByRole('checkbox', { name: /Luis/ }));
    expect(screen.getByText(t('schedule.form.pdfHint'))).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: t('schedule.form.pdf') }));
    await user.click(screen.getByRole('checkbox', { name: t('schedule.form.csv') }));
    await user.click(screen.getByRole('button', { name: t('schedule.form.create') }));
    await screen.findByText(t('schedule.saved'));
    expect(server.to('POST /api/dashboards/sales/schedules')[0]!.body).toEqual({
      frequency: 'weekly',
      weekday: 1,
      month_day: null,
      hour: 8,
      filters: { period: 'last_7_days' },
      recipients: ['ana@demo.com', 'luis@demo.com'],
      attach_csv: true,
      attach_pdf: true,
      condition: null,
    });
    const item = screen.getByRole('listitem');
    expect(item.textContent).toContain(t('schedule.when.weekly', { day: 'Monday', at: '08:00' }));
    expect(item.textContent).toContain(t('filter.last_7_days'));
    expect(item.textContent).toContain(t('schedule.to', { names: 'Ana, Luis' }));
    expect(item.textContent).toContain(t('schedule.withPdfCsv'));
  });

  it('offers no PDF where the server cannot make one, and says when one went without it', async () => {
    const sent = schedule({ attach_pdf: true, last_status: 'sent', last_error: 'pdf_failed', last_run_at: '2026-11-30T07:00:00Z' });
    fakeServer({
      'GET /api/dashboards/sales/schedules': () => page({ pdf: false, schedules: [sent] }),
      'POST /api/schedules/00000000-0000-4000-8000-000000000001/test': () => ({ sent: true, to: 'ana@demo.com', pdf_failed: true }),
    });
    show();
    const user = userEvent.setup({ delay: null });
    // It went out, without the PDF: both are said.
    await screen.findByText(t('schedule.error.pdf_failed'));
    expect(screen.getByRole('listitem').textContent).toContain(t('schedule.withPdfCsv'));
    await user.click(screen.getByRole('button', { name: t('schedule.test') }));
    await screen.findByText(t('schedule.testSentNoPdf'));
    // A delivery that has the PDF can drop it; a new one cannot ask for it.
    await user.click(screen.getByRole('button', { name: t('schedule.edit') }));
    expect((screen.getByRole('checkbox', { name: t('schedule.form.pdf') }) as HTMLInputElement).disabled).toBe(false);
    await user.click(screen.getByRole('button', { name: t('schedule.form.cancel') }));
    await user.click(screen.getByRole('button', { name: t('schedule.add') }));
    expect((screen.getByRole('checkbox', { name: t('schedule.form.pdf') }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(t('schedule.form.pdfOff'))).toBeTruthy();
  });

  it('sends it to addresses outside the team where the organization approves their domain', async () => {
    let current = page({ outside_domains: ['partner.com'] });
    const server = fakeServer({
      'GET /api/dashboards/sales/schedules': () => current,
      'POST /api/dashboards/sales/schedules': () => {
        current = page({ outside_domains: ['partner.com'], schedules: [schedule({ recipients: [{ email: 'ana@demo.com', name: 'Ana' }], outside: [{ email: 'bea@partner.com', allowed: true }] })] });
        return current.schedules[0];
      },
    });
    show();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('schedule.add') }));
    expect(screen.getByText(t('schedule.form.outsideHint', { domains: 'partner.com' }))).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: t('schedule.form.outside') }), 'bea@partner.com,\ncleo@partner.com ');
    await user.click(screen.getByRole('button', { name: t('schedule.form.create') }));
    await screen.findByText(t('schedule.saved'));
    expect(server.to('POST /api/dashboards/sales/schedules')[0]!.body).toMatchObject({ recipients: ['ana@demo.com', 'bea@partner.com', 'cleo@partner.com'] });
    expect(screen.getByRole('listitem').textContent).toContain(t('schedule.to', { names: 'Ana, bea@partner.com' }));
  });

  it('says how to send it outside the team where no domain is approved, and which addresses it skips', async () => {
    const skipped = schedule({ outside: [{ email: 'bea@partner.com', allowed: false }] });
    fakeServer({ 'GET /api/dashboards/sales/schedules': () => page({ schedules: [skipped] }) });
    show();
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('schedule.outsideBlocked', { list: 'bea@partner.com' }));
    // The delivery that still has it can take it out.
    await user.click(screen.getByRole('button', { name: t('schedule.edit') }));
    expect((screen.getByRole('textbox', { name: t('schedule.form.outside') }) as HTMLTextAreaElement).value).toBe('bea@partner.com');
    expect(screen.getByText(t('schedule.form.outsideOff'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('schedule.form.cancel') }));
    // A new one has no box for it, only the way to get one.
    await user.click(screen.getByRole('button', { name: t('schedule.add') }));
    expect(screen.queryByRole('textbox', { name: t('schedule.form.outside') })).toBeNull();
    expect(screen.getByText(t('schedule.form.outsideOff'))).toBeTruthy();
  });

  it('asks for at least one person', async () => {
    fakeServer({ 'GET /api/dashboards/sales/schedules': () => page() });
    show();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('schedule.add') }));
    await user.selectOptions(screen.getByRole('combobox', { name: t('schedule.form.frequency') }), 'monthly');
    expect(screen.getByRole('combobox', { name: t('schedule.form.monthDay') })).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: /Ana/ }));
    await user.click(screen.getByRole('button', { name: t('schedule.form.create') }));
    expect(screen.getByRole('alert').textContent).toContain(t('schedule.form.noRecipients'));
  });

  it('says why the last one failed, pauses it and sends a test to the person asking', async () => {
    let current = page({ schedules: [schedule({ last_status: 'failed', last_error: 'no_recipients', last_run_at: '2026-11-30T07:00:00Z' })] });
    const server = fakeServer({
      'GET /api/dashboards/sales/schedules': () => current,
      'PUT /api/schedules/00000000-0000-4000-8000-000000000001': () => {
        current = page({ schedules: [schedule({ paused: true })] });
        return current.schedules[0];
      },
      'POST /api/schedules/00000000-0000-4000-8000-000000000001/test': () => ({ sent: true, to: 'ana@demo.com' }),
    });
    show();
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('schedule.error.no_recipients'));
    await user.click(screen.getByRole('button', { name: t('schedule.test') }));
    await screen.findByText(t('schedule.testSent'));
    await user.click(screen.getByRole('button', { name: t('schedule.pause') }));
    await waitFor(() => expect(within(screen.getByRole('listitem')).getByText(t('schedule.paused'))).toBeTruthy());
    expect(server.to('PUT /api/schedules/00000000-0000-4000-8000-000000000001')[0]!.body).toEqual({ paused: true });
    expect(screen.getByRole('button', { name: t('schedule.resume') })).toBeTruthy();
  });

  it('sets an alert on a key figure, saying how it stands now', async () => {
    let current = page();
    const below: AlertCondition = { kind: 'threshold', figure: salesFigure, op: 'below', value: 100, repeat: false, recovery: true };
    const server = fakeServer({
      'GET /api/dashboards/sales/schedules': () => current,
      'POST /api/dashboards/sales/schedules/check': () => ({
        columns: { sales: ['campaign', 'sales'] },
        check: { values: [{ label: 'Sales', value: 210, text: '210', problem: null }], holds: false, difference: null, limit: '100' },
      }),
      'POST /api/dashboards/sales/schedules': () => {
        current = page({ schedules: [schedule({ frequency: 'hourly', weekday: null, hour: 0, condition: below, alert: { state: null, since: null, check: null, sent_at: null } })] });
        return current.schedules[0];
      },
    });
    show();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('alert.add') }));
    expect((screen.getByRole('radio', { name: t('schedule.kind.threshold') }) as HTMLInputElement).checked).toBe(true);
    // Every hour to start with: no hour to choose.
    expect((screen.getByRole('combobox', { name: t('alert.frequency') }) as HTMLSelectElement).value).toBe('hourly');
    expect(screen.queryByRole('combobox', { name: t('schedule.form.hour') })).toBeNull();
    expect((screen.getByRole('combobox', { name: t('alert.figure') }) as HTMLSelectElement).selectedOptions[0]!.textContent).toBe('Sales');
    // Without a threshold it is not complete.
    await user.click(screen.getByRole('button', { name: t('alert.create') }));
    expect(screen.getByRole('alert').textContent).toContain(t('alert.incomplete'));
    await user.type(screen.getByRole('spinbutton', { name: t('alert.value') }), '100');
    await screen.findByText(`${t('alert.now', { values: 'Sales: 210' })} — ${t('alert.notNow')}`);
    expect(server.to('POST /api/dashboards/sales/schedules/check').at(-1)!.body).toEqual({ filters: { period: 'last_30_days' }, sources: [], condition: below });
    await user.click(screen.getByRole('button', { name: t('alert.create') }));
    await screen.findByText(t('alert.saved'));
    expect(server.to('POST /api/dashboards/sales/schedules')[0]!.body).toMatchObject({ frequency: 'hourly', hour: 0, weekday: null, condition: below, recipients: ['ana@demo.com'] });
    const item = screen.getByRole('listitem');
    expect(item.textContent).toContain(t('alert.sentence.threshold', { figure: 'Sales', op: t('alert.op.below'), value: '100' }));
    expect(item.textContent).toContain(t('schedule.when.hourly'));
    expect(item.textContent).toContain(t('alert.state.unchecked'));
  });

  it('sets a reconciliation check against another source, whose columns come from the server', async () => {
    const server = fakeServer({
      'GET /api/dashboards/sales/schedules': () => page(),
      'POST /api/dashboards/sales/schedules/check': (req) => {
        const body = req.body as { condition: AlertCondition | null };
        return {
          columns: { billing: ['campaign', 'sales'] },
          check: body.condition
            ? {
                values: [
                  { label: 'Sales', value: 210, text: '210', problem: null },
                  { label: null, value: 200, text: '200', problem: null },
                ],
                holds: true,
                difference: { text: '10', percent: '5.0%' },
                limit: '1.0%',
              }
            : null,
        };
      },
      'POST /api/dashboards/sales/schedules': () => schedule(),
    });
    show();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('alert.add') }));
    await user.click(screen.getByRole('radio', { name: t('schedule.kind.match') }));
    // The second figure: the same column of the other source, once its columns are known.
    const other = screen.getAllByRole('combobox', { name: t('alert.source') });
    expect((other[0] as HTMLSelectElement).value).toBe('billing');
    await user.clear(screen.getByRole('spinbutton', { name: t('alert.tolerance') }));
    await user.type(screen.getByRole('spinbutton', { name: t('alert.tolerance') }), '1');
    await user.selectOptions(screen.getByRole('combobox', { name: t('alert.unit') }), 'percent');
    const billing = t('alert.describe', { agg: t('alert.agg.sum'), column: 'sales', source: 'Billing' });
    await screen.findByText(`${t('alert.now', { values: `Sales: 210 · ${billing}: 200 · ${t('alert.difference', { text: '10 (5.0%)' })}` })} — ${t('alert.holdsNow')}`);
    // Back to a plain delivery: no hourly check.
    await user.click(screen.getByRole('radio', { name: t('schedule.kind.always') }));
    expect((screen.getByRole('combobox', { name: t('schedule.form.frequency') }) as HTMLSelectElement).value).toBe('weekly');
    await user.click(screen.getByRole('radio', { name: t('schedule.kind.match') }));
    await user.selectOptions(screen.getByRole('combobox', { name: t('alert.frequency') }), 'daily');
    await user.click(screen.getByRole('button', { name: t('alert.create') }));
    await waitFor(() => expect(server.to('POST /api/dashboards/sales/schedules')).toHaveLength(1));
    expect(server.to('POST /api/dashboards/sales/schedules')[0]!.body).toMatchObject({
      frequency: 'daily',
      hour: 8,
      condition: {
        kind: 'match',
        figure: salesFigure,
        other: { source: 'billing', column: 'sales', aggregate: 'sum', label: null, format: null, order: null },
        tolerance: 1,
        unit: 'percent',
        repeat: false,
        recovery: true,
      },
    });
  });

  it('lists an alert that holds, with the warning sign, and since when', async () => {
    const firing = schedule({
      frequency: 'hourly',
      hour: 0,
      condition: { kind: 'threshold', figure: salesFigure, op: 'below', value: 100, repeat: false, recovery: true },
      alert: {
        state: 'firing',
        since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        check: { values: [{ label: 'Sales', value: 60, text: '60', problem: null }], holds: true, difference: null, limit: '100' },
        sent_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      },
      last_status: 'checked',
    });
    fakeServer({ 'GET /api/dashboards/sales/schedules': () => page({ schedules: [firing] }) });
    show();
    const item = await screen.findByRole('listitem');
    await waitFor(() => expect(item.textContent).toContain(t('alert.sentence.threshold', { figure: 'Sales', op: t('alert.op.below'), value: '100' })));
    const holds = within(item).getByText((_, el) => el?.className === 'schedule-error small' && el.textContent!.includes('Sales: 60'));
    expect(holds.querySelector('svg')).toBeTruthy();
    expect(item.textContent).toContain(t('alert.nextCheck', { when: '' }).trim());
    expect(item.textContent).not.toContain(t('schedule.lastSent', { when: '' }).trim());
  });

  it('lets others send themselves a test, but not change it', async () => {
    fakeServer({ 'GET /api/dashboards/sales/schedules': () => page({ schedules: [schedule({ mine: false, can_change: false, created_by: 'Marta' })] }) });
    show();
    await screen.findByText(new RegExp(t('schedule.by', { name: 'Marta' })));
    expect(screen.getByRole('button', { name: t('schedule.test') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('schedule.edit') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('schedule.delete') })).toBeNull();
  });
});
