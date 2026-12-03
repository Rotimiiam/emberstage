import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/app.html', import.meta.url), 'utf8');
const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

const workspaceView = html.slice(html.indexOf('<section id="workspace-view"'),
  html.indexOf('<nav class="mobile-nav"'));

test('members and invitation surfaces live inside the Workspace view', () => {
  assert.match(workspaceView, /id="members-panel"/);
  assert.match(workspaceView, /id="invitation-accept-panel"/);
  assert.ok(workspaceView.indexOf('id="members-panel"') < workspaceView.indexOf('id="subscription-panel"'),
    'members sit above billing on the Workspace view');
});

test('member management calls the organization-backed routes', () => {
  assert.ok(js.includes('}/invitations`, { email, role }'));
  assert.match(js, /\/invitations\/\$\{encodeURIComponent\(invitationId\)\}\/cancel/);
  assert.match(js, /\/members\/\$\{encodeURIComponent\(memberId\)\}\/role/);
  assert.match(js, /\/members\/\$\{encodeURIComponent\(memberId\)\}\/remove/);
  assert.match(js, /\/api\/auth\/invitations\/\$\{encodeURIComponent\(invitationId\)\}\/accept/);
});

test('member dialogs use shared form controls and role-specific help', () => {
  assert.match(js, /class="form-control" id="invite-email"/);
  assert.match(js, /class="form-control" id="invite-role"/);
  assert.match(js, /class="form-control" id="member-role"/);
  assert.match(js, /id="invite-role-hint"/);
  assert.match(js, /id="member-role-hint">\$\{escapeHtml\(MEMBER_ROLE_HINTS\[memberRole\(row\.role\)\]\)\}/);
  assert.match(js, /function updateMemberRoleHint\(select\)/);
  assert.doesNotMatch(js, /class="input" id="(?:invite-email|invite-role|member-role)"/);
});

test('the roster never invents a status or an extra role', () => {
  for (const role of ['Owner', 'Operator', 'Finance']) assert.ok(js.includes(`'${role}'`) || js.includes(`${role}:`), role);
  assert.doesNotMatch(js, /role-chip[^`]*\bAdmin\b/);
  assert.match(js, /MEMBER_ROLES = \['owner', 'operator', 'finance'\]/);
  const membersBlock = js.slice(js.indexOf('function renderMembersPanel'), js.indexOf('function openInviteMemberModal'));
  assert.doesNotMatch(membersBlock, /Connected|Live now|last sync|uptime/i);
});

test('the workspace owner cannot be removed and non-owners cannot mutate', () => {
  assert.match(js, /const blocked = !canManageMembers\(\) \|\| role === 'owner';/);
  assert.match(js, /The workspace owner cannot be removed\./);
  assert.match(js, /data-action="invite-member" \$\{manage \? '' : 'disabled'\}/);
});

test('invitation expiry copy is derived from the stored expiry only', () => {
  assert.match(js, /const at = Date\.parse\(invitation\.expiresAt \|\| invitation\.expires_at \|\| ''\);/);
  assert.match(js, /return 'Expiry date unavailable\.';/);
  assert.match(css, /\.member-row\s*\{/);
  assert.match(css, /@media \(max-width: 720px\)/);
});
