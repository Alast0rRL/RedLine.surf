import type { Role } from '../lib/roles';

export function RoleChips({ roles, max = 2 }: { roles: Role[]; max?: number }) {
  if (!roles.length) return null;
  const shown = roles.slice(0, max);
  const more = roles.length - shown.length;
  return (
    <span className="role-chips">
      {shown.map((role) => (
        <span className="role-chip" key={role.id}>
          <span className="role-chip__dot" style={{ backgroundColor: role.color }} aria-hidden="true" />
          {role.name}
        </span>
      ))}
      {more > 0 && <span className="role-chip role-chip--more">+{more}</span>}
    </span>
  );
}
