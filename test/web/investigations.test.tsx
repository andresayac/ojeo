import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Investigation, InvestigationsPage } from '../../web/src/api';
import { relativeTime, t } from '../../web/src/i18n';
import { InvestigationsPanel } from '../../web/src/pages/InvestigationsPanel';
import { fakeServer } from './fake-server';

/** Scheduled questions beside the analysis assistant: setting one, and what each says about its last run. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const item = (over: Partial<Investigation> = {}): Investigation => ({
  id: '00000000-0000-4000-8000-000000000001',
  question: 'How did returns go last week, and why?',
  alert_when: null,
  share: false,
  frequency: 'weekly',
  weekday: 1,
  month_day: null,
  hour: 8,
  paused: false,
  recipients: [{ email: 'ana@demo.com', name: 'Ana' }],
  next_run_at: '2026-12-07T07:00:00Z',
  last_run_at: null,
  last_status: null,
  last_error: null,
  last_conversation: null,
  ...over,
});

const page = (over: Partial<InvestigationsPage> = {}): InvestigationsPage => ({
  mail: true,
  ai: true,
  time_zone: 'Europe/Madrid',
  audience: [
    { email: 'ana@demo.com', name: 'Ana' },
    { email: 'luis@demo.com', name: 'Luis' },
  ],
  max_usd: 1.5,
  max_per_person: 5,
  items: [],
  ...over,
});

describe('InvestigationsPanel', () => {
  it('schedules the question on screen, sent only when something holds, to the people chosen', async () => {
    let current = page();
    const server = fakeServer({
      'GET /api/investigations': () => current,
      'POST /api/investigations': (req) => {
        const body = req.body as { question: string; alert_when: string | null };
        current = page({ items: [item({ question: body.question, alert_when: body.alert_when })] });
        return current.items[0];
      },
    });
    render(<InvestigationsPanel me="ana@demo.com" question="Why did sales drop last week?" />);
    const user = userEvent.setup({ delay: null });
    expect(await screen.findByText(t('inv.intro', { usd: '$1.50' }))).toBeTruthy();
    expect(screen.getByText(t('inv.none'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('inv.add') }));
    // The question of the conversation on screen, to start with; weekly on Monday at 8:00, for the person.
    expect((screen.getByRole('textbox', { name: t('inv.form.question') }) as HTMLTextAreaElement).value).toBe('Why did sales drop last week?');
    expect((screen.getByRole('checkbox', { name: /Ana/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(t('inv.form.cost', { usd: '$1.50' }))).toBeTruthy();
    // Every hour is not offered: once a day at most.
    expect(screen.queryByRole('option', { name: t('schedule.frequency.hourly') })).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: t('inv.form.onlyWhen') }));
    await user.click(screen.getByRole('button', { name: t('inv.form.create') }));
    expect(screen.getByRole('alert').textContent).toContain(t('inv.form.noWhen'));
    await user.type(screen.getByRole('textbox', { name: t('inv.form.when') }), 'sales fall more than 10 %');
    await user.click(screen.getByRole('checkbox', { name: /Luis/ }));
    await user.selectOptions(screen.getByRole('combobox', { name: t('schedule.form.frequency') }), 'weekdays');
    await user.click(screen.getByRole('button', { name: t('inv.form.create') }));
    await screen.findByText(t('inv.saved'));
    expect(server.to('POST /api/investigations')[0]!.body).toEqual({
      question: 'Why did sales drop last week?',
      alert_when: 'sales fall more than 10 %',
      share: false,
      frequency: 'weekdays',
      weekday: null,
      month_day: null,
      hour: 8,
      recipients: ['ana@demo.com', 'luis@demo.com'],
      language: 'en',
    });
    const listed = screen.getByRole('listitem');
    expect(listed.textContent).toContain('Why did sales drop last week?');
    expect(listed.textContent).toContain(t('inv.onlyWhen', { when: 'sales fall more than 10 %' }));
  });

  it('says how the last run went, with a link to its answer, and runs one now', async () => {
    const ran = new Date(Date.now() - 3_600_000).toISOString();
    const items = [
      item({ last_status: 'sent', last_run_at: ran, last_conversation: 'c1' }),
      item({ id: '00000000-0000-4000-8000-000000000002', question: 'Are returns too high?', alert_when: 'returns go above 5 %', last_status: 'quiet', last_run_at: ran, last_conversation: 'c2' }),
      item({ id: '00000000-0000-4000-8000-000000000003', question: 'Which store sold least?', last_status: 'failed', last_error: 'budget', last_run_at: ran }),
    ];
    const server = fakeServer({
      'GET /api/investigations': () => page({ items }),
      'POST /api/investigations/00000000-0000-4000-8000-000000000001/run': () => items[0],
    });
    render(<InvestigationsPanel me="ana@demo.com" question="" />);
    const user = userEvent.setup({ delay: null });
    const [sent, quiet, failed] = await screen.findAllByRole('listitem');
    expect(within(sent!).getByRole('link', { name: t('inv.openLast') }).getAttribute('href')).toBe('/analysis?chat=c1');
    expect(quiet!.textContent).toContain(t('inv.last.quiet', { when: relativeTime(ran) }));
    expect(failed!.textContent).toContain(t('inv.error.budget'));
    expect(failed!.querySelector('.schedule-error svg')).toBeTruthy();
    await user.click(within(sent!).getByRole('button', { name: t('inv.run') }));
    await screen.findByText(t('inv.running'));
    await waitFor(() => expect(server.to('POST /api/investigations/00000000-0000-4000-8000-000000000001/run')).toHaveLength(1));
  });

  it('offers nothing to schedule without email', async () => {
    fakeServer({ 'GET /api/investigations': () => page({ mail: false }) });
    render(<InvestigationsPanel me="ana@demo.com" question="" />);
    await screen.findByText(t('inv.noMail'));
    expect(screen.queryByRole('button', { name: t('inv.add') })).toBeNull();
  });
});
