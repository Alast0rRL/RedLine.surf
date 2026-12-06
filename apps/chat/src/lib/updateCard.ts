/**
 * «Вышла новая версия» — окно на весь экран с кнопкой «Обновить» (раньше — карточка внизу).
 */
export function showUpdateCard(apply: () => void): void {
  if (document.querySelector('.update-card')) return;
  const card = document.createElement('div');
  card.className = 'update-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Вышла новая версия');

  const box = document.createElement('div');
  box.className = 'update-card__box';

  const mark = document.createElement('div');
  mark.className = 'update-card__mark';
  mark.setAttribute('aria-hidden', 'true');

  const text = document.createElement('h2');
  text.className = 'update-card__text';
  text.textContent = 'Вышла новая версия';

  const sub = document.createElement('p');
  sub.className = 'update-card__sub';
  sub.textContent = 'Обновите приложение — в новой версии исправления и улучшения.';

  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'update-card__later';
  later.textContent = 'Позже';
  later.addEventListener('click', () => {
    card.classList.add('is-leaving');
    card.addEventListener('animationend', () => card.remove(), { once: true });
    // без анимации (уменьшенное движение) animationend может не прийти
    window.setTimeout(() => card.remove(), 400);
  });

  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'update-card__go';
  go.textContent = 'Обновить';
  go.addEventListener('click', () => {
    go.disabled = true;
    go.textContent = 'Обновляем…';
    apply();
  });

  box.append(mark, text, sub, go, later);
  card.append(box);
  document.body.appendChild(card);
}
