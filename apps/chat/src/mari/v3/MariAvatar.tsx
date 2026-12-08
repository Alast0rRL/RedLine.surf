/**
 * Место RedHead на сцене. Нарисованная из фигур девушка убрана (владелец 08.12.2026: «переделать
 * полностью на реалистичный стиль»). Пока реалистичной модели нет — мягкое красное «сердце»,
 * которое дышит; живая реалистичная RedHead (этап 4) встанет ровно на это место.
 *
 * mood: calm — обычное дыхание; strict — чаще и ярче (например, пора пить воду).
 */
export function MariAvatar({ mood = 'calm' }: { mood?: 'calm' | 'strict' }) {
  return (
    <div className={`mari3-avatar is-${mood}`} role="img" aria-label="RedHead">
      <span className="mari3-avatar__halo" aria-hidden="true" />
      <span className="mari3-avatar__core" aria-hidden="true" />
    </div>
  );
}
