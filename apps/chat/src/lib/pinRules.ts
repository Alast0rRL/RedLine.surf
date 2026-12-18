/** Правила PIN без зависимостей: их берут и чат (lib/pin), и лёгкая страница входа Redline ID. */
export const PIN_MIN = 4;
export const PIN_MAX = 6;
export const PIN_HINT = `От ${PIN_MIN} до ${PIN_MAX} цифр`;
/** PIN — только цифры, от PIN_MIN до PIN_MAX. */
export const pinOk = (pin: string) => /^[0-9]+$/.test(pin) && pin.length >= PIN_MIN && pin.length <= PIN_MAX;
