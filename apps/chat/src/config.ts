/**
 * Настройки приходят во время выполнения из /config.json — его генерирует
 * контейнер из .env (docker/config.sh), в разработке — public/config.json.
 * Так один и тот же билд работает с любым сервером, а в репозитории нет адресов.
 */
export interface AppConfig {
  /** Адрес homeserver для клиента, например https://matrix.example.org */
  homeserverUrl: string;
  /** server_name — домен в адресах пользователей (@name:server_name) */
  serverName: string;
  /** URL push-шлюза, как его видит homeserver (…/_matrix/push/v1/notify). Пусто — без web push */
  pushGatewayUrl: string;
  /** Публичный VAPID-ключ (base64url). Пусто — без web push */
  vapidPublicKey: string;
  /** Пользователи-боты: их сообщения рисуются как карточки бота */
  botUsers: string[];
  /** Кнопки звонков показываются только когда заданы адреса LiveKit */
  calls: boolean;
  /** MXID владельца, которому доступен раздел «RedHead». Пусто — раздел скрыт */
  mariOwner: string;
}

let base: AppConfig | null = null;
/** Ключи приложения Telegram (my.telegram.org). Нет — вкладки Telegram нет. */
let telegram: { apiId: number; apiHash: string } | null = null;

const CONFIG_CACHE = 'rl.config';

/**
 * config.json с повторами: при перезапуске сервера или обрыве связи он на секунды недоступен —
 * раньше это сразу давало «Не удалось загрузить настройки» до перезагрузки страницы.
 * Есть сохранённая копия — берём её сразу после первой неудачи, иначе пробуем ещё 5 раз.
 */
async function fetchConfig(): Promise<unknown> {
  let cached: unknown = null;
  try {
    const s = localStorage.getItem(CONFIG_CACHE);
    cached = s ? JSON.parse(s) : null;
  } catch {
    cached = null;
  }
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) {
      if (cached) return cached;
      await new Promise((r) => setTimeout(r, Math.min(8000, 1000 * 2 ** (attempt - 1))));
    }
    try {
      const res = await fetch('/config.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`config.json: HTTP ${res.status}`);
      const raw: unknown = await res.json();
      try {
        localStorage.setItem(CONFIG_CACHE, JSON.stringify(raw));
      } catch {
        /* без сохранения — не страшно */
      }
      return raw;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Нет связи с сервером');
}

export async function loadConfig(): Promise<AppConfig> {
  if (base) return base;
  const raw = (await fetchConfig()) as Partial<AppConfig> & { telegram?: { apiId?: number | string; apiHash?: string } };
  if (!raw.homeserverUrl || !raw.serverName) throw new Error('config.json: нужны homeserverUrl и serverName');
  base = {
    homeserverUrl: raw.homeserverUrl.replace(/\/+$/, ''),
    serverName: raw.serverName,
    pushGatewayUrl: raw.pushGatewayUrl ?? '',
    vapidPublicKey: raw.vapidPublicKey ?? '',
    botUsers: (raw.botUsers ?? []).filter(Boolean),
    calls: raw.calls === true,
    mariOwner: typeof raw.mariOwner === 'string' ? raw.mariOwner.trim() : '',
  };
  const tgId = Number(raw.telegram?.apiId);
  telegram = tgId > 0 && raw.telegram?.apiHash ? { apiId: tgId, apiHash: raw.telegram.apiHash } : null;
  return base;
}

export function telegramConfig(): { apiId: number; apiHash: string } | null {
  return telegram;
}

/** Звонки включены на сервере. */
export function callsEnabled(): boolean {
  return getConfig().calls;
}

export function getConfig(): AppConfig {
  if (!base) throw new Error('config not loaded');
  return base;
}
