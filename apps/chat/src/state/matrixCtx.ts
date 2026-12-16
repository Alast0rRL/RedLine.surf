import { createContext, useContext } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { PersonalLink } from '../lib/personalLink';

/** Контекст Matrix без тяжёлых импортов: им пользуются лёгкие компоненты (в том числе сайт RedHead без Matrix). */

export type AppStatus = 'boot' | 'logged-out' | 'starting' | 'ready' | 'fatal';

export interface MatrixState {
  status: AppStatus;
  client: MatrixClient | null;
  /** null — синхронизация в норме; иначе состояние проблемы */
  syncProblem: 'reconnecting' | 'error' | null;
  error: string | null;
  /** Текст шага открытия чата, который надо показать после входа. */
  progress: string | null;
  login: (username: string, password: string) => Promise<void>;
  enterPin: (link: PersonalLink, pin: string) => Promise<void>;
  logout: () => Promise<void>;
}

export const Ctx = createContext<MatrixState | null>(null);

export function useMatrix(): MatrixState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useMatrix outside MatrixProvider');
  return v;
}

/** Клиент в экранах, которые показываются только в состоянии ready. */
export function useClient(): MatrixClient {
  const { client } = useMatrix();
  if (!client) throw new Error('client not ready');
  return client;
}
