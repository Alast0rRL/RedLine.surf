import { useEffect, useRef } from 'react';
import { attachServiceMenu, serviceItems } from '@redline/ui';
import '@redline/ui/service-menu.css';
import '@redline/ui/fonts/logo.css';
import { useMatrix } from '../state/matrixCtx';
import { getConfig } from '../config';
import { openAddon, useAddons } from '../lib/addons';
import { useMyRoleIds } from '../hooks/useUserRoles';
import { navigate } from '../hooks/useHashRoute';

export function ServiceLogo() {
  const ref = useRef<HTMLSpanElement>(null);
  const { client } = useMatrix();
  const owner = getConfig().mariOwner;
  const isOwner = !!owner && client?.getUserId() === owner;
  const addons = useAddons(isOwner);
  const hasHome = isOwner && !!addons?.installed.some((a) => a.id === 'home' && a.valid);
  const roleIds = useMyRoleIds();
  const family = roleIds.includes('family');
  const minecraft = roleIds.includes('minecraft');

  useEffect(() => {
    const anchor = ref.current;
    if (!anchor) return;
    // Меню сервисов — одно на все сайты (redline-ui/services.js); чат в нём отмечен как текущий.
    const items = serviceItems({
      current: 'chat',
      roles: [...(isOwner ? ['owner'] : []), ...(family ? ['family'] : []), ...(minecraft ? ['minecraft'] : [])],
      overrides: {
        // внутри приложения: Home — дополнением, если стоит; RedHead — своим экраном
        ...(hasHome ? { home: { onSelect: () => openAddon('home') } } : {}),
        redhead: { onSelect: () => navigate.redhead() },
      },
    });
    // в шапке списка чатов — из её нижней линии, в боковом меню — обычным всплывающим списком
    const header = anchor.closest<HTMLElement>('.topbar');
    return attachServiceMenu(anchor, header ? { items, header } : { items });
  }, [isOwner, hasHome, family, minecraft]);

  return <span className="topbar__logo" ref={ref}>Redline</span>;
}
