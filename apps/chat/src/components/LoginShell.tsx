import type { ReactNode } from 'react';
import { RedLines } from './ui';
import { ThemeToggle } from './ThemeToggle';
import { Waves } from './Waves';

/**
 * Окно входа Redline: фон с красными линиями и волнами, карточка, заголовок «Redline <title>».
 * Одно на чат (screens/Login.tsx) и на единый вход Redline ID (src/auth — home, Dockge и др.):
 * поменял здесь или в стилях .login — поменялось везде.
 */
export function LoginShell({
  title,
  eyebrow,
  children,
  footer,
}: {
  title: string;
  eyebrow?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <main className="screen login">
      <RedLines />
      <ThemeToggle className="screen__theme" />
      <div className="login__card rl-card rl-card--lg">
        {eyebrow && <span className="rl-eyebrow">{eyebrow}</span>}
        <h1 className="login__title">
          Redline <span>{title}</span>
        </h1>
        {children}
        {footer}
      </div>
      <Waves />
    </main>
  );
}
