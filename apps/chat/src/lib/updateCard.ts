/**
 * «Вышла новая версия»: тихая карточка внизу экрана с кнопкой «Обновить».
 * Раньше это был общий тост — белая плашка капсом на всю ширину, которая появлялась
 * дважды и перезапускала приложение по нажатию на любой тост («Скопировано» тоже).
 */
export function showUpdateCard(apply: () => void): void {
  if (document.querySelector('.update-card')) return;
  const card = document.createElement('div');
  card.className = 'update-card';
  card.setAttribute('role', 'status');

  const text = document.createElement('span');
  text.className = 'update-card__text';
  text.textContent = 'Вышла новая версия';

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

  card.append(text, later, go);
  document.body.appendChild(card);
}
