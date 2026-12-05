import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DesignChoices, DesignSystem, DesignTokens, TeamAdmin } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { DesignPreview, DesignSystemsSetting } from '../../web/src/pages/AdminDesignSystems';
import { TeamDesignForm } from '../../web/src/pages/AdminTeam';
import { designOf, LookPicker } from '../../web/src/pages/LookPicker';
import { PLATFORM_DESIGN } from '../../src/shared/design';
import { fakeServer } from './fake-server';

/** Design systems in the web app: the organization's editor, the team's default and a dashboard's look. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const BRAND: DesignTokens = { accent: '#1d4ed8', palette: ['#1d4ed8', '#ea580c', '#0d9488'], font: 'system', display: 'body', radius: 12, cards: 'shadow', tables: 'stripes' };
const SYSTEM: DesignSystem = { id: 'brand', name: 'Brand', tokens: BRAND, updated_at: '2026-12-01T10:00:00Z', updated_by: 'Ana', teams: ['Spain'] };
const CHOICES: DesignChoices = { default: 'brand', systems: [{ id: 'brand', name: 'Brand', tokens: BRAND }, { id: 'retail', name: 'Retail', tokens: PLATFORM_DESIGN }] };

describe('the organization’s design systems', () => {
  it('lists each system with its colors and the teams that use it', () => {
    render(<DesignSystemsSetting org="demo" systems={[SYSTEM]} reload={vi.fn()} />);
    const row = screen.getByText('Brand').closest('li')!;
    expect(within(row).getByText(t('ds.usedBy', { teams: 'Spain' }), { exact: false })).toBeTruthy();
    expect(within(row).getByRole('button', { name: t('ds.deleteNamed', { name: 'Brand' }) })).toBeTruthy();
  });

  it('creates one from the platform’s look, refusing an accent too light to read', async () => {
    const reload = vi.fn();
    const server = fakeServer({ 'POST /api/admin/orgs/demo/design-systems': () => ({ ...SYSTEM, id: 'corporate', name: 'Corporate', teams: [] }) });
    render(<DesignSystemsSetting org="demo" systems={[]} reload={reload} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('ds.new') }));
    await user.type(screen.getByRole('textbox', { name: t('ds.name') }), 'Corporate');
    const hex = screen.getByRole('textbox', { name: t('ds.accentHex') });
    await user.clear(hex);
    await user.type(hex, '#ffd166');
    expect(screen.getByText(/Too light to read as text/)).toBeTruthy();
    expect(screen.getByRole('button', { name: t('ds.create') })).toHaveProperty('disabled', true);
    await user.clear(hex);
    await user.type(hex, '#1d4ed8');
    await user.click(screen.getByRole('radio', { name: '12 px' }));
    await user.click(screen.getByRole('radio', { name: t('ds.cards.shadow') }));
    await user.click(screen.getByRole('button', { name: t('ds.paletteRemove', { n: 8 }) }));
    await user.click(screen.getByRole('button', { name: t('ds.create') }));
    await waitFor(() => expect(server.to('POST /api/admin/orgs/demo/design-systems')).toHaveLength(1));
    expect(server.to('POST /api/admin/orgs/demo/design-systems')[0]!.body).toEqual({
      name: 'Corporate',
      tokens: { ...PLATFORM_DESIGN, accent: '#1d4ed8', radius: 12, cards: 'shadow', palette: PLATFORM_DESIGN.palette.slice(0, 7) },
    });
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it('changes one and deletes another, once the admin confirms', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const server = fakeServer({
      'PUT /api/admin/orgs/demo/design-systems/brand': () => SYSTEM,
      'DELETE /api/admin/orgs/demo/design-systems/brand': () => ({ ok: true }),
    });
    render(<DesignSystemsSetting org="demo" systems={[SYSTEM]} reload={vi.fn()} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('ds.edit') }));
    await user.selectOptions(screen.getByRole('combobox', { name: t('ds.font') }), 'serif');
    await user.click(screen.getByRole('button', { name: t('ds.save') }));
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/demo/design-systems/brand')[0]?.body).toEqual({ name: 'Brand', tokens: { ...BRAND, font: 'serif' } }));
    await user.click(await screen.findByRole('button', { name: t('ds.deleteNamed', { name: 'Brand' }) }));
    expect(window.confirm).toHaveBeenCalledWith(t('ds.confirmDeleteUsed', { name: 'Brand', teams: 'Spain' }));
    await waitFor(() => expect(server.to('DELETE /api/admin/orgs/demo/design-systems/brand')).toHaveLength(1));
  });

  it('previews the tokens as a small page, in either theme', () => {
    const { container } = render(<DesignPreview tokens={BRAND} mode="dark" />);
    const figure = container.querySelector('figure')!;
    expect(figure.dataset['theme']).toBe('dark');
    expect(figure.dataset['cards']).toBe('shadow');
    expect(figure.style.getPropertyValue('--radius')).toBe('12px');
    expect(figure.style.getPropertyValue('--accent')).not.toBe('#1d4ed8');
    expect(container.querySelectorAll('.ds-pv-chart span')).toHaveLength(3);
  });
});

describe("a team's design system", () => {
  const team = (design: DesignChoices) => ({ design }) as unknown as TeamAdmin;

  it('is picked from the organization’s, or left as the platform’s look', async () => {
    const server = fakeServer({ 'PUT /api/admin/teams/demo/spain/design-system': (r) => r.body });
    const reload = vi.fn();
    render(<TeamDesignForm team="demo/spain" data={team(CHOICES)} reload={reload} />);
    const select = screen.getByRole('combobox', { name: t('team.design.title') }) as HTMLSelectElement;
    expect(select.value).toBe('brand');
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(server.to('PUT /api/admin/teams/demo/spain/design-system')[0]?.body).toEqual({ design: null }));
    expect(await screen.findByText(t('team.design.saved'))).toBeTruthy();
  });

  it('says where systems come from when the organization has none', () => {
    render(<TeamDesignForm team="demo/spain" data={team({ default: null, systems: [] })} reload={vi.fn()} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText(t('team.design.none'))).toBeTruthy();
  });
});

describe("a dashboard's look", () => {
  it("is drawn with the system it names, else the team's, and 'platform' with none", () => {
    expect(designOf({}, CHOICES)?.id).toBe('brand');
    expect(designOf({ design: 'retail' }, CHOICES)?.id).toBe('retail');
    expect(designOf({ design: 'gone' }, CHOICES)?.id).toBe('brand');
    expect(designOf({ design: 'platform' }, CHOICES)).toBeNull();
    expect(designOf({}, { default: null, systems: CHOICES.systems })).toBeNull();
  });

  it('picks a design system, and takes the system’s accent unless it picks its own', async () => {
    const onChange = vi.fn();
    render(<LookPicker look={{ accent: 'teal' }} onChange={onChange} theme="light" designs={CHOICES} />);
    const user = userEvent.setup({ delay: null });
    const select = screen.getByRole('combobox', { name: t('look.design') }) as HTMLSelectElement;
    expect(select.options[0]!.textContent).toBe(t('look.design.team', { name: 'Brand' }));
    await user.selectOptions(select, 'retail');
    expect(onChange).toHaveBeenLastCalledWith({ accent: 'teal', design: 'retail' });
    const fromSystem = screen.getByRole('radio', { name: t('look.accent.system', { name: 'Brand' }) });
    expect(fromSystem.getAttribute('aria-checked')).toBe('false');
    await user.click(fromSystem);
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it('offers no design system where the organization has none', () => {
    render(<LookPicker look={{}} onChange={vi.fn()} theme="light" designs={{ default: null, systems: [] }} />);
    expect(screen.queryByRole('combobox', { name: t('look.design') })).toBeNull();
    expect(screen.getByRole('radio', { name: t('look.accent.emerald') }).getAttribute('aria-checked')).toBe('true');
  });
});
