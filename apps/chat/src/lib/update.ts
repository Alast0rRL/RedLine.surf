import { nativeCheckUpdate, nativeUpdateStatus } from './native';

const POLL_MS = 1000;
const OLD_APP_MS = 60_000;
const TOTAL_MS = 180_000;

const ERROR_TEXT = 'Не получилось обновить — скачайте APK';

/**
 * Запускает нативное обновление и опрашивает его состояние, пока не станет понятен исход.
 * Возвращает функцию отмены опроса (вызывать при размонтировании).
 */
export function startNativeUpdate(
  onText: (text: string, showApkLink: boolean, retry: boolean) => void,
): () => void {
  if (!nativeCheckUpdate()) {
    onText('Скачайте и установите APK — в этой версии нет автообновления', true, false);
    return () => {};
  }
  const started = Date.now();
  let timer = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    window.clearInterval(timer);
  };

  const tick = () => {
    if (stopped) return;
    const elapsed = Date.now() - started;
    const st = nativeUpdateStatus();
    if (st === null) {
      // старое приложение без updateStatus — исхода не узнать
      if (elapsed >= OLD_APP_MS) {
        onText('Если приложение не обновилось — скачайте APK и установите вручную', true, false);
        stop();
      } else {
        onText('Скачиваю обновление… приложение перезапустится само', false, false);
      }
      return;
    }
    if (elapsed >= TOTAL_MS) {
      onText(ERROR_TEXT, true, false);
      stop();
      return;
    }
    switch (st) {
      case 'checking':
        onText('Проверяю…', false, false);
        break;
      case 'downloading':
        onText('Скачиваю обновление…', false, false);
        break;
      case 'installing':
        onText('Устанавливаю… приложение перезапустится', false, false);
        break;
      case 'confirm':
        onText('Подтвердите установку в окне Android', false, false);
        break;
      case 'done':
        onText('Готово, перезапускаю…', false, false);
        break;
      case 'latest':
        onText('У вас последняя версия', false, false);
        stop();
        break;
      case 'need_permission':
        onText('Разрешите Redline устанавливать приложения, вернитесь и нажмите «Обновить» ещё раз', false, true);
        stop();
        break;
      case 'error':
        onText(ERROR_TEXT, true, false);
        stop();
        break;
      default:
        break;
    }
  };

  tick();
  if (!stopped) timer = window.setInterval(tick, POLL_MS);
  return stop;
}
