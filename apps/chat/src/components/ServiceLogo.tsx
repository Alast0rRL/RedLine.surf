import { useEffect, useRef } from 'react';
import { attachServiceMenu, type ServiceMenuItem } from '@redline/ui';
import '@redline/ui/service-menu.css';
import '@redline/ui/fonts/logo.css';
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
    // Меню сервисов — как на Redline Home: логотипы сайтов, выезжает из нижней линии шапки.
    // Текущий сайт (чат) в списке не повторяем; RedHead и Home видит только владелец.
    const items: ServiceMenuItem[] = [
      ...(hasHome ? [{
        id: 'home',
        label: 'Redline Home',
        logo: [{ text: 'Redline', accent: true }, { text: ' Home' }],
        onSelect: () => openAddon('home'),
      }] : []),
      {
        id: 'minecraft',
        label: 'Redline Minecraft',
        logo: [{ text: 'Redline', accent: true }, { text: ' Minecraft' }],
        href: 'https://minecraft.redline.surf',
      },
      ...(isOwner ? [{
        id: 'redhead',
        label: 'RedHead',
        logo: [{ text: 'Red', accent: true }, { text: 'Head' }],
        onSelect: () => navigate.redhead(),
      }] : []),
    ];
    // в шапке списка чатов — из её нижней линии, в боковом меню — обычным всплывающим списком
    const header = anchor.closest<HTMLElement>('.topbar');
    return attachServiceMenu(anchor, header ? { items, header } : { items });
  }, [isOwner, hasHome]);

  return <span className="topbar__logo" ref={ref}>Redline</span>;
}
