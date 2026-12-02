import { useEffect, useState } from 'react';
import { getConfig } from '../config';
import { Avatar, Button, Card, Field, Icon, Modal, toast } from '../components/ui';
import { navigate } from '../hooks/useHashRoute';
import { useMyAdmin } from '../hooks/useUserRoles';
import { friendlyError } from '../lib/account';
import { formatLogin } from '../lib/login';
import {
  createRole,
  deleteRole,
  getAllRoleUsers,
  getRoles,
  setUserRoles,
  leaveRemovedRoleRooms,
  updateRole,
  type Role,
  type RoleUser,
} from '../lib/roles';
import { useClient } from '../state/MatrixContext';
import '../styles/roles.css';

const DEFAULT_COLOR = '#e5484d';
const BUILT_IN = new Set(['admin', 'family', 'minecraft']);
const FIXED_CONTACTS = [
  { id: 'family', label: 'Семья' },
  { id: 'minecraft', label: 'Minecraft' },
];

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function roleId(name: string, taken: Set<string>): string {
  let base = name
    .toLowerCase()
    .replace(/[а-яё]/g, (ch) => TRANSLIT[ch] ?? ch)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/g, '');
  if (!base) base = 'role';
  if (!/^[a-z]/.test(base)) base = `role_${base}`;
  if (base.length < 2) base = base.padEnd(2, '0');

  let id = base;
  for (let n = 2; taken.has(id); n += 1) {
    const suffix = `_${n}`;
    id = `${base.slice(0, 32 - suffix.length)}${suffix}`;
  }
  return id;
}

function roomLocalpart(value: string): string {
  return value.trim().replace(/^#/, '').split(':')[0].trim();
}

function fullAlias(localpart: string, server: string): string {
  return `#${localpart}:${server}`;
}

function contactLabel(id: string, roles: Role[]): string {
  if (id === '*') return 'Все';
  const fixed = FIXED_CONTACTS.find((c) => c.id === id);
  if (fixed) return fixed.label;
  return roles.find((r) => r.id === id)?.name ?? id;
}

function sortedRoles(roles: Role[]): Role[] {
  return [...roles].sort((a, b) => b.position - a.position || a.name.localeCompare(b.name, 'ru'));
}

interface Draft {
  name: string;
  color: string;
  contacts: string[];
  roomsText: string;
  manage: boolean;
}

function draftFrom(role: Role | null, server: string): Draft {
  return {
    name: role?.name ?? '',
    color: role?.color ?? DEFAULT_COLOR,
    contacts: role ? [...role.contacts] : ['family'],
    roomsText: (role?.rooms ?? []).map((r) => fullAlias(roomLocalpart(r), server)).join(', '),
    manage: !!role?.manage,
  };
}

function RoleEditor({
  role,
  roles,
  token,
  server,
  onClose,
  onSaved,
}: {
  role: Role | null;
  roles: Role[];
  token: string;
  server: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(role, server));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(draftFrom(role, server));
    setError(null);
  }, [role, server]);

  const all = draft.contacts.includes('*');
  const options = new Map(FIXED_CONTACTS.map((c) => [c.id, c.label]));
  for (const r of roles) {
    if (r.id !== role?.id && !options.has(r.id)) options.set(r.id, r.name);
  }
  for (const value of draft.contacts) {
    if (!options.has(value)) options.set(value, contactLabel(value, roles));
  }

  const setContact = (id: string, checked: boolean) => {
    setDraft((d) => ({
      ...d,
      contacts: checked ? [...d.contacts.filter((c) => c !== '*'), id] : d.contacts.filter((c) => c !== id),
    }));
  };

  const save = async () => {
    const name = draft.name.trim();
    if (!name) return setError('Введите название роли');
    const color = draft.color.trim();
    if (!/^#[0-9a-f]{6}$/i.test(color)) return setError('Цвет укажите в формате #rrggbb');

    setError(null);
    setSaving(true);
    const data = {
      name,
      color,
      contacts: all ? ['*'] : [...new Set(draft.contacts.filter((c) => c !== '*'))],
      rooms: [...new Set(draft.roomsText.split(/[\s,;]+/).map(roomLocalpart).filter(Boolean))],
      manage: draft.manage,
    };
    try {
      if (role) {
        await updateRole(token, role.id, data);
      } else {
        const createData = { ...data, id: roleId(name, new Set(roles.map((r) => r.id))) };
        await createRole(token, createData);
      }
      toast(role ? 'Роль сохранена' : 'Роль создана', { variant: 'success' });
      onSaved();
    } catch (e) {
      const message = friendlyError(e, role ? 'Не удалось сохранить роль' : 'Не удалось создать роль');
      setError(message);
      toast(message, { variant: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => !saving && onClose()}
      title={role ? `Роль: ${role.name}` : 'Новая роль'}
      actions={
        <>
          <Button variant="primary" size="lg" busy={saving} disabled={saving} onClick={() => void save()}>Сохранить</Button>
          <Button variant="ghost" size="lg" disabled={saving} onClick={onClose}>Отмена</Button>
        </>
      }
    >
      <div className="role-form">
        <Field
          label="Название"
          value={draft.name}
          maxLength={40}
          disabled={saving}
          onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
        />
        <div className="role-color-row">
          <label className="role-color">
            <span className="rl-label">Цвет</span>
            <input
              type="color"
              value={/^#[0-9a-f]{6}$/i.test(draft.color) ? draft.color : DEFAULT_COLOR}
              disabled={saving}
              aria-label="Цвет роли"
              onChange={(e) => setDraft((d) => ({ ...d, color: e.target.value }))}
            />
          </label>
          <Field
            label="HEX"
            value={draft.color}
            maxLength={7}
            disabled={saving}
            onChange={(e) => setDraft((d) => ({ ...d, color: e.target.value }))}
          />
        </div>
        <div className="role-form__group">
          <span className="rl-label">Контакты</span>
          <label className="check-row">
            <input
              type="checkbox"
              checked={all}
              disabled={saving}
              onChange={(e) => setDraft((d) => ({ ...d, contacts: e.target.checked ? ['*'] : [] }))}
            />
            <span>Все</span>
          </label>
          <div className="role-options">
            {[...options].map(([id, label]) => (
              <label className="check-row" key={id}>
                <input
                  type="checkbox"
                  checked={!all && draft.contacts.includes(id)}
                  disabled={saving || all}
                  onChange={(e) => setContact(id, e.target.checked)}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </div>
        <Field
          label="Автовход в комнаты"
          hint="Например: #family, #admins:example.org. Сохраняются имена комнат без «#» и домена"
          value={draft.roomsText}
          disabled={saving}
          onChange={(e) => setDraft((d) => ({ ...d, roomsText: e.target.value }))}
        />
        <label className="check-row">
          <input
            type="checkbox"
            checked={draft.manage}
            disabled={saving}
            onChange={(e) => setDraft((d) => ({ ...d, manage: e.target.checked }))}
          />
          <span>Может управлять ролями</span>
        </label>
        {error && <p className="rl-hint rl-hint--error" role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

export function Roles() {
  const client = useClient();
  const admin = useMyAdmin();
  const token = client.getAccessToken();
  const server = getConfig().serverName;
  const me = client.getUserId();

  const [roles, setRoles] = useState<Role[]>([]);
  const [users, setUsers] = useState<RoleUser[]>([]);
  const [rolesBusy, setRolesBusy] = useState(true);
  const [usersBusy, setUsersBusy] = useState(true);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [editor, setEditor] = useState<{ role: Role | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Role | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [query, setQuery] = useState('');
  const [userTarget, setUserTarget] = useState<RoleUser | null>(null);
  const [userRoles, setUserRolesDraft] = useState<string[]>([]);
  const [userSaving, setUserSaving] = useState(false);

  useEffect(() => {
    if (!admin || !token) return;
    let cancelled = false;
    setRolesBusy(true);
    setRolesError(null);
    getRoles(token).then(
      (list) => {
        if (!cancelled) setRoles(sortedRoles(list));
      },
      (e) => {
        if (!cancelled) setRolesError(friendlyError(e, 'Не удалось загрузить роли'));
      },
    ).finally(() => {
      if (!cancelled) setRolesBusy(false);
    });
    return () => {
      cancelled = true;
    };
  }, [admin, token, retry]);

  useEffect(() => {
    if (!admin || !token) return;
    let cancelled = false;
    setUsersBusy(true);
    setUsersError(null);
    getAllRoleUsers(token).then(
      (list) => {
        if (!cancelled) setUsers(list);
      },
      (e) => {
        if (!cancelled) setUsersError(friendlyError(e, 'Не удалось загрузить список пользователей'));
      },
    ).finally(() => {
      if (!cancelled) setUsersBusy(false);
    });
    return () => {
      cancelled = true;
    };
  }, [admin, token, retry]);

  const reload = () => setRetry((n) => n + 1);

  const mxidOf = (id: string): string => {
    if (id.startsWith('@')) return id;
    const [local, domain] = id.split(':');
    return `@${local}:${domain || server}`;
  };

  const displayName = (user: RoleUser): string => {
    const id = mxidOf(user.user_id);
    return client.getUser(id)?.displayName || formatLogin(id);
  };

  const confirmDelete = async () => {
    if (!token || !deleteTarget) return;
    setDeleting(true);
    try {
      await deleteRole(token, deleteTarget.id);
      toast('Роль удалена', { variant: 'success' });
      setDeleteTarget(null);
      reload();
    } catch (e) {
      toast(friendlyError(e, 'Не удалось удалить роль'), { variant: 'error' });
    } finally {
      setDeleting(false);
    }
  };

  const openUser = (user: RoleUser) => {
    setUserTarget(user);
    setUserRolesDraft([...user.roles]);
  };

  const saveUser = async () => {
    if (!token || !userTarget) return;
    const rolesToSave = mxidOf(userTarget.user_id) === me && !userRoles.includes('admin')
      ? [...userRoles, 'admin']
      : userRoles;
    setUserSaving(true);
    try {
      await setUserRoles(token, mxidOf(userTarget.user_id), rolesToSave);
      // снятая роль — человек выходит и из её групп
      const removed = roles.filter((r) => userTarget.roles.includes(r.id) && !rolesToSave.includes(r.id) && r.rooms.length > 0);
      if (removed.length) await leaveRemovedRoleRooms(client, mxidOf(userTarget.user_id), removed);
      toast('Роли сохранены', { variant: 'success' });
      setUserTarget(null);
      reload();
    } catch (e) {
      toast(friendlyError(e, 'Не удалось сохранить роли'), { variant: 'error' });
    } finally {
      setUserSaving(false);
    }
  };

  const term = query.trim().toLowerCase();
  const shownUsers = users.filter((user) => {
    if (!term) return true;
    return displayName(user).toLowerCase().includes(term) || mxidOf(user.user_id).toLowerCase().includes(term);
  });

  if (!admin || !token) {
    return (
      <section className="pane pane--room" aria-label="Роли">
        <header className="topbar topbar--room topbar--page">
          <Button variant="ghost" icon aria-label="Назад" onClick={() => navigate.backToSettings()}>
            <Icon name="back" />
          </Button>
          <span className="topbar__title"><span className="topbar__name">Роли</span></span>
        </header>
        <div className="settings">
          <Card solid className="settings-card">
            <p className="settings-card__text">Недостаточно прав</p>
          </Card>
        </div>
      </section>
    );
  }

  return (
    <section className="pane pane--room" aria-label="Роли">
      <header className="topbar topbar--room topbar--page">
        <Button variant="ghost" icon aria-label="Назад" onClick={() => navigate.backToSettings()}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title"><span className="topbar__name">Роли</span></span>
      </header>
      <div className="settings">
        <Card solid className="settings-card">
          <h2 className="settings-card__title"><Icon name="shield" size={18} /> Роли</h2>
          <Button variant="primary" size="sm" onClick={() => setEditor({ role: null })}>
            <Icon name="plus" size={18} /> Создать роль
          </Button>
          {rolesError && (
            <>
              <p className="rl-hint rl-hint--error" role="alert">{rolesError}</p>
              <Button variant="secondary" size="sm" onClick={reload}>Повторить</Button>
            </>
          )}
          {rolesBusy && !roles.length && !rolesError && <p className="settings-card__text">Загружаем роли…</p>}
          {!rolesBusy && !roles.length && !rolesError && <p className="settings-card__text">Ролей пока нет</p>}
          {!!roles.length && !rolesError && (
            <ul className="people-list">
              {sortedRoles(roles).map((role) => (
                <li className="people-row" key={role.id}>
                  <span className="role-swatch" style={{ backgroundColor: role.color }} aria-hidden="true" />
                  <span className="people-row__main">
                    <span className="people-row__name">
                      {role.name}
                      {role.manage && <span className="role-manage">управление ролями</span>}
                    </span>
                    <span className="role-tags">
                      {role.contacts.map((value) => (
                        <span className="role-tag" key={`contact-${value}`}>{contactLabel(value, roles)}</span>
                      ))}
                      {role.rooms.map((room) => {
                        const local = roomLocalpart(room);
                        return <span className="role-tag role-tag--room" key={`room-${room}`}>{fullAlias(local, server)}</span>;
                      })}
                      {!role.contacts.length && !role.rooms.length && (
                        <span className="people-row__meta">Без контактов и комнат</span>
                      )}
                    </span>
                  </span>
                  <span className="people-row__actions">
                    <Button size="sm" variant="secondary" onClick={() => setEditor({ role })}>Изменить</Button>
                    {!BUILT_IN.has(role.id) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon
                        aria-label={`Удалить роль ${role.name}`}
                        onClick={() => setDeleteTarget(role)}
                      >
                        <Icon name="trash" size={18} />
                      </Button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card solid className="settings-card">
          <h2 className="settings-card__title"><Icon name="userPlus" size={18} /> Люди и роли</h2>
          <input
            className="rl-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск по имени или логину"
            aria-label="Поиск по имени или логину"
            autoComplete="off"
          />
          {usersError && (
            <>
              <p className="rl-hint rl-hint--error" role="alert">{usersError}</p>
              <Button variant="secondary" size="sm" onClick={reload}>Повторить</Button>
            </>
          )}
          {usersBusy && !users.length && !usersError && <p className="settings-card__text">Загружаем людей…</p>}
          {!usersBusy && !shownUsers.length && !usersError && <p className="settings-card__text">Люди не найдены</p>}
          {!!shownUsers.length && !usersError && (
            <ul className="people-list">
              {shownUsers.map((user) => {
                const id = mxidOf(user.user_id);
                const assigned = roles.filter((r) => user.roles.includes(r.id));
                return (
                  <li className="people-row" key={user.user_id}>
                    <button type="button" className="person-pick" onClick={() => openUser(user)}>
                      <Avatar client={client} name={displayName(user)} seed={id} size="sm" />
                      <span className="people-row__main">
                        <span className="people-row__name">
                          {displayName(user)}
                          {id === me && <span className="person-tag">вы</span>}
                        </span>
                        <span className="role-tags">
                          {assigned.length
                            ? assigned.map((role) => (
                              <span className="role-tag" key={role.id}>
                                <span className="role-swatch" style={{ backgroundColor: role.color }} aria-hidden="true" />
                                {role.name}
                              </span>
                            ))
                            : <span className="people-row__meta">Без ролей</span>}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      {editor && (
        <RoleEditor
          role={editor.role}
          roles={roles}
          token={token}
          server={server}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            reload();
          }}
        />
      )}

      <Modal
        open={!!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
        title={`Удалить роль ${deleteTarget?.name ?? ''}?`}
        actions={
          <>
            <Button variant="danger" size="lg" busy={deleting} disabled={deleting} onClick={() => void confirmDelete()}>
              Удалить
            </Button>
            <Button variant="ghost" size="lg" disabled={deleting} onClick={() => setDeleteTarget(null)}>Отмена</Button>
          </>
        }
      >
        <p>Роль пропадёт у всех людей. Отменить это нельзя.</p>
      </Modal>

      <Modal
        open={!!userTarget}
        onClose={() => !userSaving && setUserTarget(null)}
        title={`Роли: ${userTarget ? displayName(userTarget) : ''}`}
        actions={
          <>
            <Button variant="primary" size="lg" busy={userSaving} disabled={userSaving} onClick={() => void saveUser()}>
              Сохранить
            </Button>
            <Button variant="ghost" size="lg" disabled={userSaving} onClick={() => setUserTarget(null)}>Отмена</Button>
          </>
        }
      >
        <div className="role-options">
          {sortedRoles(roles).map((role) => {
            const disabled = !!userTarget && mxidOf(userTarget.user_id) === me && role.id === 'admin';
            return (
              <label className="check-row" key={role.id}>
                <input
                  type="checkbox"
                  checked={userRoles.includes(role.id)}
                  disabled={userSaving || disabled}
                  onChange={(e) => setUserRolesDraft((list) => (
                    e.target.checked ? [...list, role.id] : list.filter((id) => id !== role.id)
                  ))}
                />
                <span className="role-swatch" style={{ backgroundColor: role.color }} aria-hidden="true" />
                <span>{role.name}</span>
              </label>
            );
          })}
          {!roles.length && <p className="settings-card__text">Ролей пока нет</p>}
        </div>
      </Modal>
    </section>
  );
}
