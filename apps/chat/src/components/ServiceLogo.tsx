import { useEffect, useRef } from 'react';
import { attachServiceMenu, type ServiceMenuItem } from '@redline/ui';
import '@redline/ui/service-menu.css';
import { useMatrix } from '../state/matrixCtx';
import { getConfig } from '../config';
import { openAddon, useAddons } from '../lib/addons';
import { navigate } from '../hooks/useHashRoute';

export function ServiceLogo() {
  const ref = useRef<HTMLSpanElement>(null);
  const { client } = useMatrix();
  const owner = getConfig().mariOwner;
  const isOwner = !!owner && client?.getUserId() === owner;
  const addons = useAddons(isOwner);
  const hasHome = isOwner && !!addons?.installed.some((a) => a.id === 'home' && a.valid);

  useEffect(() => {
    const anchor = ref.current;
    if (!anchor) return;
    const items: ServiceMenuItem[] = [
      {
        id: 'chat',
        label: 'Redline Чат',
        hint: 'chat.redline.surf',
        onSelect: () => { location.hash = '#/'; },
        current: true,
      },
      {
        id: 'minecraft',
        label: 'Redline Minecraft',
        hint: 'minecraft.redline.surf',
        href: 'https://minecraft.redline.surf',
      },
      ...(isOwner ? [{
        id: 'redhead',
        label: 'RedHead',
        onSelect: () => navigate.redhead(),
      }] : []),
      ...(hasHome ? [{
        id: 'home',
        label: 'Redline Home',
        onSelect: () => openAddon('home'),
      }] : []),
    ];
    return attachServiceMenu(anchor, { items });
  }, [isOwner, hasHome]);

  return <span className="topbar__logo" ref={ref}>Redline</span>;
}
