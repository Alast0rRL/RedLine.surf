/**
 * RedHead на сцене — фото-героиня (владелец 08.12.2026), вырезана с фона, низ уходит в прозрачность.
 * Файл: public/redhead/redhead.webp. За ней — красное свечение, оно «дышит».
 *
 * mood: calm — обычное дыхание свечения; strict — чаще и ярче (например, пора пить воду).
 */
export function RedHeadAvatar({ mood = 'calm' }: { mood?: 'calm' | 'strict' }) {
  return (
    <div className={`rh3-avatar is-${mood}`} role="img" aria-label="RedHead">
      <span className="rh3-avatar__halo" aria-hidden="true" />
      <img className="rh3-avatar__img" src="/redhead/redhead.webp" alt="" draggable={false} decoding="async" />
    </div>
  );
}
