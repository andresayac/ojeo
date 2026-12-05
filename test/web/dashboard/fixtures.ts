import type { Dashboard, DashboardData } from '../../../web/src/api';

/** A dashboard as the server sends it; each test changes what it is about. */
export function dashboard(over: Partial<Omit<Dashboard, 'version' | 'doc'>> & { version?: Partial<Dashboard['version']>; doc?: Partial<Dashboard['doc']> } = {}): Dashboard {
  const { version, doc, ...rest } = over;
  return {
    name: 'sales',
    title: 'Sales',
    owner: 'ana@demo.com',
    mine: true,
    visibility: 'team',
    edit_policy: 'role',
    can_share: true,
    area: null,
    published: false,
    unpublished_changes: true,
    can_edit: true,
    can_manage: true,
    can_delete: true,
    draft_version: 2,
    published_version: null,
    updated_at: '2026-12-04T10:00:00Z',
    archived: false,
    archived_at: null,
    archived_by: null,
    template: null,
    can_publish_team: true,
    can_publish_area: false,
    can_publish_private: true,
    frame_html: '<section data-block="totals" data-pt-node="1"><h2 data-pt-node="2">Totals</h2></section>',
    frame_plugins: ['core'],
    locale: 'en-US',
    currency: 'USD',
    design: null,
    ...rest,
    version: { kind: 'draft', number: 2, author: 'Ana', saved_at: '2026-12-04T10:00:00Z', ...version },
    doc: { title: 'Sales', html: '<section data-block="totals"><h2>Totals</h2></section>', data: { totals: { dataset: 'totals' } }, ...doc },
  };
}

export function pageData(over: Partial<DashboardData> = {}): DashboardData {
  return {
    filters: {},
    data: { totals: { columns: [{ name: 'sales', type: 'Int32' }], rows: [[10]], truncated: false } },
    loaded_at: '2026-12-04T10:00:00Z',
    ...over,
  };
}
