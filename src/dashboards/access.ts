import type { Role } from '../admin.js';

/**
 * Who sees and who edits a dashboard, as plain rules over a few facts about
 * one person and one dashboard. The dashboards service applies them to the
 * person asking, the access panel to every member of the team, and
 * EDITABLE_SQL says the editing rule in SQL where a query must filter by it.
 */

export type Visibility = 'private' | 'area' | 'team';
export type EditPolicy = 'role' | 'listed';

export interface AccessFacts {
  visibility: Visibility;
  edit_policy: EditPolicy;
  /** The person owns the dashboard. */
  owner: boolean;
  role: Role;
  /** The person is a member of the dashboard's area. */
  in_area: boolean;
  /** What the person was granted on this dashboard. */
  grant: 'view' | 'edit' | null;
}

/**
 * Editing the draft: the owner; a person granted edit, whatever their role; a
 * lead, for a team or area dashboard; an editor, for a team dashboard or one
 * of their area's, unless editing is only for the people listed.
 */
export function edits(f: AccessFacts): boolean {
  if (f.owner || f.grant === 'edit') return true;
  if (f.visibility === 'private') return false;
  if (f.role === 'lead') return true;
  if (f.role !== 'editor' || f.edit_policy === 'listed') return false;
  return f.visibility === 'team' || f.in_area;
}

/** Seeing the published dashboard: the owner, anyone granted access, and its audience (the team, or its area and the team's leads). */
export function seesPublished(f: AccessFacts): boolean {
  if (f.owner || f.grant !== null) return true;
  if (f.visibility === 'team') return true;
  return f.visibility === 'area' && (f.in_area || f.role === 'lead');
}

/**
 * The editing rule in SQL, for the dashboard aliased `d`, the person whose id
 * is the parameter `user` (such as $3) and whose role is the parameter `role`.
 */
export const EDITABLE_SQL = (user: string, role: string) => `(
  d.owner_id = ${user}
  OR EXISTS (SELECT 1 FROM dashboard_access g WHERE g.dashboard_id = d.id AND g.user_id = ${user} AND g.can_edit)
  OR (d.visibility <> 'private' AND ${role} = 'lead')
  OR (d.visibility <> 'private' AND ${role} = 'editor' AND d.edit_policy = 'role'
      AND (d.visibility = 'team' OR EXISTS (SELECT 1 FROM area_members am WHERE am.area_id = d.area_id AND am.user_id = ${user})))
)`;
