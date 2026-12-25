import { useEffect, useRef } from 'react';
import { attachServiceMenu, type ServiceMenuItem } from '@redline/ui';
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
    // Меню сервисов — как на Redline Home: логотипы сайтов, выезжает из нижней линии шапки.
    // Текущий сайт (чат) в списке не повторяем. По ролям: владельцу всё, семье Home, Minecraft — сайт игры.
    // Это только меню: доступ проверяют сами сервисы.
    const items: ServiceMenuItem[] = [
      ...(isOwner || family ? [{
        id: 'home',
        label: 'Redline Home',
        logo: [{ text: 'Redline', accent: true }, { text: ' Home' }],
        ...(hasHome ? { onSelect: () => openAddon('home') } : { href: 'https://home.redline.surf' }),
      }] : []),
      ...(isOwner || minecraft ? [{
        id: 'minecraft',
        label: 'Redline Minecraft',
        logo: [{ text: 'Redline', accent: true }, { text: ' Minecraft' }],
        href: 'https://minecraft.redline.surf',
      }] : []),
      ...(isOwner ? [{
        id: 'redhead',
        label: 'RedHead',
        logo: [{ text: 'Red', accent: true }, { text: 'Head' }],
        onSelect: () => navigate.redhead(),
      }, {
        id: 'dvai',
        label: 'DvAI',
        logo: [{ text: 'Dv', accent: true }, { text: 'AI' }],
        href: 'https://dvai.home.redline.surf',
      }] : []),
    ];
    // в шапке списка чатов — из её нижней линии, в боковом меню — обычным всплывающим списком
    const header = anchor.closest<HTMLElement>('.topbar');
    return attachServiceMenu(anchor, header ? { items, header } : { items });
  }, [isOwner, hasHome, family, minecraft]);

  return <span className="topbar__logo" ref={ref}>Redline</span>;
}
