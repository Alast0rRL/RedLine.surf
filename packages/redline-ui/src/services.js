// Список сервисов для меню у логотипа — один на чат, Home и сайт Minecraft.
// Это только меню: доступ проверяют сами сервисы.
const SERVICES = [
  { id: 'chat', label: 'Redline Chat', parts: ['Redline', ' Chat'], href: 'https://chat.redline.surf', roles: ['family', 'minecraft', 'guest'] },
  { id: 'home', label: 'Redline Home', parts: ['Redline', ' Home'], href: 'https://home.redline.surf', roles: ['family'] },
  { id: 'minecraft', label: 'Redline Minecraft', parts: ['Redline', ' Minecraft'], href: 'https://minecraft.redline.surf', roles: ['minecraft', 'guest'] },
  { id: 'redhead', label: 'RedHead', parts: ['Red', 'Head'], href: 'https://redhead.redline.surf', roles: [] },
  { id: 'dvai', label: 'DvAI', parts: ['Dv', 'AI'], href: 'https://dvai.home.redline.surf', roles: [] },
];

/**
 * @param current id сайта, на котором меню: он всегда в списке и отмечен
 * @param roles 'owner' видит всё; остальные — 'family', 'minecraft', 'guest' (неизвестный посетитель)
 * @param overrides по id: свои href или onSelect (например, открыть внутри приложения)
 */
export function serviceItems({ current, roles = [], overrides = {} }) {
  const owner = roles.includes('owner');
  return SERVICES
    .filter((s) => owner || s.id === current || s.roles.some((r) => roles.includes(r)))
    .map((s) => {
      const item = { id: s.id, label: s.label, logo: [{ text: s.parts[0], accent: true }, { text: s.parts[1] }] };
      if (s.id === current) return { ...item, current: true };
      return { ...item, ...(overrides[s.id] ?? { href: s.href }) };
    });
}

/** Кто смотрит: подсказка для меню на сайтах без общего входа (ставит Redline Home). */
export function menuRolesFromCookie(cookie = document.cookie) {
  const m = /(?:^|;\s*)rl_menu=(owner|family)(?:;|$)/.exec(cookie);
  return m ? [m[1]] : ['guest'];
}
