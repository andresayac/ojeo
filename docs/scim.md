# Directory sync with SCIM 2.0

An organization's directory (Microsoft Entra ID, Okta, Google Workspace,
JumpCloud, or any other SCIM 2.0 client) can keep the organization's people
here up to date. It adds them, keeps their names and emails, and says which of
its groups they are in. When it deactivates someone, their access here ends at
once.

It builds on the organization's [single sign-on](../README.md): the directory
works only within its email domains, and its groups give teams with the same
group rules. Set up single sign-on first. The directory can be turned on before
anyone signs in with it, so people find their teams ready at their first
sign-in.

## Setting it up

1. On the organization's page (**Administration › Organization**), under
   **Directory sync (SCIM)**, choose **Create token**. Copy the token: it is
   shown once and only its hash is kept.
2. In the directory's provisioning settings for the platform, enter:
   - **Address** (tenant URL, base URL): `PUBLIC_URL/scim/v2`, as the page shows it.
   - **Token**: the token, sent as `Authorization: Bearer …`.
3. Assign the people and groups that should reach the platform, and start
   provisioning.

A new token replaces the old one at once. **Remove token** stops the directory
from reaching the platform. The people it added stay as they are.

### Microsoft Entra ID

In the Entra admin center, open the enterprise application used for single
sign-on (or a new non-gallery one), then **Provisioning**:

- **Provisioning Mode**: Automatic. **Tenant URL**: the address. **Secret
  Token**: the token. **Test Connection** should succeed.
- **Mappings**: the default ones work. Users are matched by `userName`
  (`userPrincipalName`); their email comes from `mail` in
  `emails[type eq "work"].value`. Groups send their object id as `externalId`.
  So a single sign-on rule that names a group by its id (as Entra's groups claim
  sends them) matches the same group here.
- Assign users and groups under **Users and groups**, then turn
  **Provisioning Status** on.

The platform reads Entra's booleans written as text (`"False"`) and its member
changes with or without the `?aadOptscim062020` flag.

### Okta

In the application's **General** tab, set **Provisioning** to SCIM. Then, in
**Provisioning › Integration**:

- **SCIM connector base URL**: the address. **Unique identifier field for
  users**: `userName`.
- **Supported provisioning actions**: Push New Users, Push Profile Updates,
  Push Groups.
- **Authentication Mode**: HTTP Header, with the token.

In **Provisioning › To App**, enable Create Users, Update User Attributes and
Deactivate Users. Push groups from the **Push Groups** tab. Okta's groups claim
sends group names, so rules name groups by name.

## What the directory does here

- **People.** A person needs an email in one of the single sign-on's domains:
  the primary (or work, or first) email, or a `userName` that is an email.
  Someone new gets an account without a password; they sign in with the
  provider. Someone who already has an account here is taken over, unless they
  are an installation admin or belong to another organization (the directory
  gets `409`). Names and emails follow the directory's changes.
- **Groups.** Each group the directory pushes is kept with its members. The
  single sign-on's rules give teams and roles by the group's name or its
  `externalId`, as soon as membership changes, not only at the next sign-in.
  A group no rule names gives nothing. Teams the groups gave follow the groups
  (added, role changed, taken out); teams an admin gave by hand stay as the
  admin set them.
- **Deactivating** (`active: false`) or **deleting** someone ends their access
  to the organization at once. They leave its teams, even as a team's last
  lead. Their sessions, personal tokens, share links and delivery
  subscriptions end, as when an admin removes them, and they lose an
  organization admin role. They can sign in neither with the provider nor with
  a password. Activating them again gives back the teams their groups give. A
  deleted person answers `404` and can be created again by the directory.
- Everything the directory does is in the organization's activity log: who it
  added, deactivated, activated or deleted, and which groups changed.

## What the server supports

- `/Users` and `/Groups`: `POST`, `GET` (list and by id), `PUT`, `PATCH`,
  `DELETE`.
- Filters with `eq`: `userName`, `externalId` and `emails` (or
  `emails[type eq "work"].value`) for people, and `displayName` and
  `externalId` for groups. Comparisons ignore case. Lists page with
  `startIndex` and `count` (at most 200), and groups may leave their members
  out (`excludedAttributes=members`).
- `PATCH` with `add`, `replace` and `remove`, with a path (`active`,
  `displayName`, `name.givenName`, `emails[type eq "work"].value`, `members`,
  `members[value eq "…"]`) or without one (a value with the attributes).
  Attributes the platform does not keep, such as a title or a department, are
  accepted and left alone.
- `/ServiceProviderConfig`, `/ResourceTypes` and `/Schemas`.
- Not supported: bulk operations, sorting, ETags and password changes.

Answers are `application/scim+json`, and errors use SCIM's error schema with a
`detail` that says what to change. Bodies are limited to 1 MB.
