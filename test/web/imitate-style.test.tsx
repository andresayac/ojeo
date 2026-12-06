import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DesignTokens } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { DesignSystemsSetting } from '../../web/src/pages/AdminDesignSystems';
import { CopyLook } from '../../web/src/pages/dashboard/CopyLook';
import { fakeServer } from './fake-server';

/** Imitating a style (CRE-14): a design system read from a picture, and the look of another dashboard. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const READ: DesignTokens = { accent: '#5c4300', palette: ['#ffd400', '#1f2a44', '#5b7f95'], font: 'system', display: 'body', radius: 4, cards: 'border', tables: 'lines' };

describe('a design system from a picture', () => {
  it('sends the picture, and opens the editor with what was read, the picture beside it, to review before saving', async () => {
    const server = fakeServer({
      'POST /api/admin/orgs/demo/design-systems/from-image': () => ({ name: 'Informe amarillo', tokens: READ, notes: 'Amarillo de marca y azul marino.', fixed: ['accent_contrast'] }),
      'POST /api/admin/orgs/demo/design-systems': () => ({ id: 'informe-amarillo', name: 'Informe amarillo', tokens: READ, updated_at: '', updated_by: 'Ana', teams: [] }),
    });
    const { container } = render(<DesignSystemsSetting org="demo" systems={[]} reload={vi.fn()} />);
    const user = userEvent.setup({ delay: null });
    const picture = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'report.png', { type: 'image/png' });
    await user.upload(container.querySelector('input[type="file"]')! as HTMLInputElement, picture);
    expect(await screen.findByText('Amarillo de marca y azul marino.')).toBeTruthy();
    expect(screen.getByText(t('ds.fromImage.darkened'))).toBeTruthy();
    // A data address: the page's policy takes no blob: images.
    expect(screen.getByRole('img', { name: t('ds.fromImage.picture') }).getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect((screen.getByRole('textbox', { name: t('ds.name') }) as HTMLInputElement).value).toBe('Informe amarillo');
    expect(server.to('POST /api/admin/orgs/demo/design-systems/from-image')[0]!.query.get('language')).toMatch(/^(en|es)$/);
    // Nothing is saved until the admin does.
    expect(server.to('POST /api/admin/orgs/demo/design-systems')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: t('ds.create') }));
    await waitFor(() => expect(server.to('POST /api/admin/orgs/demo/design-systems')[0]?.body).toEqual({ name: 'Informe amarillo', tokens: READ }));
  });
});

describe('the look of another dashboard', () => {
  it('is copied into this draft, from the dashboards the person sees but this one', async () => {
    fakeServer({
      'GET /api/dashboards': () => ({ dashboards: [{ name: 'sales', title: 'Sales' }, { name: 'funnel', title: 'Funnel' }] }),
      'GET /api/dashboards/funnel': () => ({ doc: { title: 'Funnel', html: '', look: { design: 'brand', accent: 'indigo', density: 'compact' } } }),
    });
    const onCopy = vi.fn();
    render(<CopyLook current="sales" onCopy={onCopy} />);
    const user = userEvent.setup({ delay: null });
    const select = screen.getByRole('combobox', { name: t('look.copyFrom') });
    await user.click(select);
    await waitFor(() => expect(screen.getByRole('option', { name: 'Funnel' })).toBeTruthy());
    expect(screen.queryByRole('option', { name: 'Sales' })).toBeNull();
    await user.selectOptions(select, 'funnel');
    await user.click(screen.getByRole('button', { name: t('look.copy') }));
    await waitFor(() => expect(onCopy).toHaveBeenCalledWith({ design: 'brand', accent: 'indigo', density: 'compact' }, 'Funnel'));
  });
});
