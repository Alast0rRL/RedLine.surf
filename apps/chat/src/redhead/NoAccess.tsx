import { useRedHeadEmbedded, useRedHeadStandalone } from './clientContext';

/** «Нет доступа»; на отдельном сайте RedHead (не в iframe) — с кнопкой входа через Redline ID. */
export function NoAccess({ className }: { className: string }) {
  const standalone = useRedHeadStandalone();
  const embedded = useRedHeadEmbedded();
  return (
    <div className={className}>
      <p>Нет доступа</p>
      {standalone && !embedded && (
        <a className="rl-btn rl-btn--primary" href={`https://home.redline.surf/auth/?rd=${encodeURIComponent(location.href)}`}>
          Войти
        </a>
      )}
    </div>
  );
}
