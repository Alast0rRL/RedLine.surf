"""Шестиугольник здоровья: показатели, нормы и баллы 0–100 по шести осям (SPEC «Изменения 0.14»).

Нормы — из карточек «Шестиугольник Биомашины» владельца (питание, сон, активность, привычки,
психология, медицина). Здесь только чистые функции: на входе — показатели по дням за неделю,
на выходе — баллы осей. БД и картинка — в service.py и chart.py.

Главное правило: нет данных — это «нет данных» (None), а не 0. Ось без данных не тянет
шестиугольник к центру и не становится «слабым местом».

Как устроен балл оси: у оси несколько частей (у питания — овощи, соль, сахар…). Каждая часть
получает 0–100 или None (нет данных). Балл оси — среднее частей с данными. Части без данных
перечисляются в подписи («не посчитано: соль, сахар»).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, timedelta

WINDOW_DAYS = 7          # шестиугольник считается за последние 7 дней, включая сегодня
MED_FRESH_DAYS = 365     # медицина: проверка «свежая», если была не больше года назад (карточка «Медицина»)


@dataclass(frozen=True)
class Metric:
    """Показатель дня: подпись по-русски, единица, допустимые пределы (защита от опечаток),
    ось, к которой относится. time=True — время «ЧЧ:ММ», хранится минутами от полуночи."""
    label: str
    unit: str
    low: float
    high: float
    axis: str
    time: bool = False


# Все показатели, которые принимает POST /hex и команды бота. Имена — английские (как в JSON),
# подписи — русские (для сообщений). Пределы — «так не бывает», а не нормы.
METRICS: dict[str, Metric] = {
    # --- питание: оценивает кайдзен по еде за день ---
    "veg_fruit_g":   Metric("овощи и фрукты", "г", 0, 5000, "nutrition"),
    "wholegrain_g":  Metric("цельнозерновые (сухой вес)", "г", 0, 2000, "nutrition"),
    "fish_g":        Metric("рыба и морепродукты", "г", 0, 3000, "nutrition"),
    "legumes_g":     Metric("бобовые (сухой вес)", "г", 0, 3000, "nutrition"),
    "salt_g":        Metric("соль", "г", 0, 100, "nutrition"),
    "added_sugar_g": Metric("добавленный сахар", "г", 0, 1000, "nutrition"),
    "sat_fat_g":     Metric("насыщенные жиры", "г", 0, 500, "nutrition"),
    "trans_fat_g":   Metric("трансжиры", "г", 0, 100, "nutrition"),
    "kcal":          Metric("калории", "ккал", 0, 15000, "nutrition"),
    # --- сон: ночь, после которой владелец проснулся в этот день ---
    "sleep_start":   Metric("лёг", "", 0, 1439, "sleep", time=True),
    "sleep_end":     Metric("встал", "", 0, 1439, "sleep", time=True),
    # --- физическая активность за день ---
    "steps":               Metric("шаги", "", 0, 100_000, "activity"),
    "strength_min":        Metric("силовая", "мин", 0, 600, "activity"),
    "cardio_moderate_min": Metric("кардио умеренное", "мин", 0, 1440, "activity"),
    "cardio_vigorous_min": Metric("кардио интенсивное", "мин", 0, 1440, "activity"),
    # --- вредные привычки за день ---
    "alcohol_g":     Metric("алкоголь (этанол)", "г", 0, 1000, "habits"),
    "cigarettes":    Metric("сигареты", "шт", 0, 200, "habits"),
    # --- психология: самооценка дня ---
    "mood":          Metric("самочувствие", "из 5", 1, 5, "psychology"),
}

# Медицина: что проверять раз в год (карточка «Медицина»). Ключ → (подпись, слова для /med).
MED_ITEMS: dict[str, tuple[str, tuple[str, ...]]] = {
    "therapist":   ("визит к терапевту", ("терапевт", "врач")),
    "pressure":    ("давление", ("давление", "ад")),
    "glucose":     ("сахар в крови", ("сахар", "глюкоза")),
    "cholesterol": ("холестерин", ("холестерин",)),
    "bmi":         ("индекс массы тела", ("имт", "вес")),
    "blood":       ("общий анализ крови", ("оак", "кровь", "анализ")),
}

# Оси по кругу — как на схеме владельца: сверху «Вредные привычки», дальше по часовой стрелке
AXES: list[tuple[str, str]] = [
    ("habits", "Вредные привычки"),
    ("sleep", "Сон"),
    ("activity", "Физ. активность"),
    ("nutrition", "Питание"),
    ("medicine", "Медицина"),
    ("psychology", "Психология"),
]

# Один конкретный шаг на неделю для самой слабой части самой слабой оси (подпись к /hex)
TIPS: dict[str, str] = {
    "veg_fruit": "добавляй к каждому обеду и ужину тарелку овощей или фрукт — так выходит 400+ г в день",
    "wholegrain": "замени белый хлеб и рис на цельнозерновые: овсянка, гречка, бурый рис — 50+ г сухого веса в день",
    "fish": "запланируй рыбу на 2 ужина недели (по 150 г) — это 300 г",
    "legumes": "добавь бобовые 3 раза за неделю: суп с чечевицей, нут, фасоль — 400 г сухого веса в неделю",
    "salt": "не досаливай готовую еду и убери колбасы и снеки — соли до 5 г в день",
    "sugar": "убери сладкие напитки и десерт после еды — добавленного сахара до 50 г в день",
    "sat_fat": "меньше жирного мяса, сливочного масла и сыра — насыщенных жиров до 25 г в день",
    "trans_fat": "откажись от фастфуда, выпечки и маргарина на неделю — трансжиров до 2 г",
    "kcal": "держи калории в своей норме — записывай еду в Мари до еды",
    "sleep_duration": "ложись так, чтобы спать 7–9 часов: поставь будильник «пора спать»",
    "sleep_regular": "ложись и вставай в одно время каждый день, даже в выходные (разброс до часа)",
    "strength": "поставь в календарь 2 силовые по 30+ минут: железо, резина или свой вес",
    "cardio": "набери 150 минут умеренного кардио за неделю: например, 5 прогулок быстрым шагом по 30 минут",
    "steps": "добавь прогулку 20–30 минут каждый день — это 8–10 тысяч шагов",
    "alcohol": "сделай неделю без алкоголя или ограничься одним вечером",
    "smoking": "курение — главный риск в шестиугольнике: поговори с врачом о помощи в отказе",
    "mood": "запланируй на неделю отдых и встречу с людьми, которым доверяешь; если тяжело — обратись к психологу",
    "therapist": "запишись к терапевту: раз в год, с давлением, сахаром, холестерином, ИМТ и ОАК",
    "pressure": "измерь давление — это 2 минуты в аптеке или дома",
    "glucose": "сдай анализ на сахар в крови",
    "cholesterol": "сдай анализ на холестерин",
    "bmi": "взвесься и посчитай ИМТ",
    "blood": "сдай общий анализ крови",
}


@dataclass(frozen=True)
class Part:
    """Часть оси: key — для подсказки (TIPS), label — подпись, score — 0–100 или None, detail — факт."""
    key: str
    label: str
    score: float | None
    detail: str = ""


@dataclass(frozen=True)
class Axis:
    key: str
    label: str
    parts: list[Part] = field(default_factory=list)

    @property
    def score(self) -> float | None:
        """Среднее частей с данными; ни одной — None («нет данных»)."""
        known = [p.score for p in self.parts if p.score is not None]
        return round(sum(known) / len(known)) if known else None

    @property
    def missing(self) -> list[str]:
        return [p.label for p in self.parts if p.score is None]


@dataclass(frozen=True)
class HexReport:
    start: date
    end: date
    axes: list[Axis]

    def axis(self, key: str) -> Axis:
        return next(a for a in self.axes if a.key == key)

    def weakest(self) -> tuple[Axis, Part] | None:
        """Самая слабая ось с данными и в ней самая слабая часть. Нет данных нигде — None."""
        scored = [a for a in self.axes if a.score is not None]
        if not scored:
            return None
        axis = min(scored, key=lambda a: a.score)  # при равенстве — первая по кругу
        part = min((p for p in axis.parts if p.score is not None), key=lambda p: p.score)
        return axis, part


# ------------------------------------------------------------------ шкалы
def up_to(value: float, target: float) -> float:
    """«Набрать не меньше target»: 0 → 0 баллов, target и больше → 100, между — линейно."""
    return max(0.0, min(1.0, value / target)) * 100


def limit(value: float, lim: float) -> float:
    """«Не больше lim»: до lim — 100 баллов, дальше линейно до 0 при двойной норме."""
    if value <= lim:
        return 100.0
    return max(0.0, 1 - (value - lim) / lim) * 100


def band(value: float, lo: float, hi: float, zero_lo: float, zero_hi: float) -> float:
    """«В коридоре lo..hi»: внутри — 100; ниже — линейно до 0 к zero_lo; выше — до 0 к zero_hi."""
    if value < lo:
        return max(0.0, (value - zero_lo) / (lo - zero_lo)) * 100
    if value > hi:
        return max(0.0, (zero_hi - value) / (zero_hi - hi)) * 100
    return 100.0


def alcohol_score(week_g: float) -> float:
    """Этанол за неделю (карточка «Вредные привычки»): 0 г — 100; до 200 г (минус 0,5 года жизни) —
    плавно до 70; 200–350 г (минус 1–2 года) — до 40; больше 350 г (минус 4–5 лет) — до 0 к 700 г."""
    points = [(0, 100), (200, 70), (350, 40), (700, 0)]
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if week_g <= x1:
            return y0 + (y1 - y0) * (week_g - x0) / (x1 - x0)
    return 0.0


def _fmt(x: float) -> str:
    """Число для подписи: 12 → «12», 3.456 → «3,5»."""
    return f"{x:.0f}" if abs(x - round(x)) < 0.05 or abs(x) >= 100 else f"{x:.1f}".replace(".", ",")


def _hm(minutes: float) -> str:
    m = int(round(minutes))
    return f"{m // 60} ч {m % 60:02d} мин"


# ------------------------------------------------------------------ оси
Days = dict[date, dict[str, float]]  # день → {показатель: значение}


def _values(days: Days, key: str) -> list[float]:
    return [d[key] for d in days.values() if key in d]


def nutrition_axis(days: Days, kcal_norm: float | None) -> Axis:
    """Питание. Среднее за день — по дням, когда показатель прислан (кайдзен присылает и нули).
    Рыба и бобовые — норма на неделю: среднее за день × 7."""
    parts: list[Part] = []

    def avg(key: str) -> float | None:
        vals = _values(days, key)
        return sum(vals) / len(vals) if vals else None

    def goal(key: str, metric: str, label: str, target: float, per_week: bool = False) -> None:
        a = avg(metric)
        if a is None:
            parts.append(Part(key, label, None))
        elif per_week:
            parts.append(Part(key, label, up_to(a * 7, target), f"≈{_fmt(a * 7)} г/нед из {_fmt(target)}"))
        else:
            parts.append(Part(key, label, up_to(a, target), f"{_fmt(a)} г/день из {_fmt(target)}"))

    def cap(key: str, metric: str, label: str, lim: float) -> None:
        a = avg(metric)
        parts.append(Part(key, label, None) if a is None else
                     Part(key, label, limit(a, lim), f"{_fmt(a)} г/день, норма до {_fmt(lim)}"))

    goal("veg_fruit", "veg_fruit_g", "овощи и фрукты", 400)
    goal("wholegrain", "wholegrain_g", "цельнозерновые", 50)
    goal("fish", "fish_g", "рыба", 300, per_week=True)
    goal("legumes", "legumes_g", "бобовые", 400, per_week=True)
    cap("salt", "salt_g", "соль", 5)
    cap("sugar", "added_sugar_g", "сахар", 50)
    cap("sat_fat", "sat_fat_g", "насыщенные жиры", 25)
    cap("trans_fat", "trans_fat_g", "трансжиры", 2)

    # Калории: каждый день — в коридоре нормы ±10 % (100 баллов), ±50 % и дальше — 0; балл — среднее
    kcals = _values(days, "kcal")
    if not kcals or not kcal_norm:
        parts.append(Part("kcal", "калории" if kcal_norm else "калории (нет нормы — заполните /settings)", None))
    else:
        n = kcal_norm
        day_scores = [band(k, 0.9 * n, 1.1 * n, 0.5 * n, 1.5 * n) for k in kcals]
        parts.append(Part("kcal", "калории", sum(day_scores) / len(day_scores),
                          f"{_fmt(sum(kcals) / len(kcals))} ккал/день, норма {_fmt(n)}"))
    return Axis("nutrition", "Питание", parts)


def sleep_axis(days: Days) -> Axis:
    """Сон: длительность 7–9 ч (меньше — до 0 к 5 ч, больше — до 0 к 11 ч) и регулярность —
    разброс времени отбоя и подъёма за неделю до 1 часа (100), 3 часа и больше — 0.
    Балл = 70 % длительность + 30 % регулярность (регулярность — от двух ночей)."""
    nights = [(d["sleep_start"], d["sleep_end"]) for d in days.values() if "sleep_start" in d and "sleep_end" in d]
    if not nights:
        return Axis("sleep", "Сон", [Part("sleep_duration", "длительность", None),
                                     Part("sleep_regular", "регулярность", None)])
    # Длительность: подъём «на следующий день», если он раньше отбоя (23:30 → 07:10)
    durations = [(end - start) % 1440 for start, end in nights]
    dur_score = sum(band(m / 60, 7, 9, 5, 11) for m in durations) / len(durations)
    duration = Part("sleep_duration", "длительность", dur_score, f"в среднем {_hm(sum(durations) / len(durations))}, норма 7–9 ч")
    if len(nights) < 2:
        return Axis("sleep", "Сон", [duration, Part("sleep_regular", "регулярность (нужно 2+ ночи)", None)])
    # Отбой считаем от полудня, чтобы 23:30 и 00:30 были рядом (а не на разных концах суток)
    beds = [(s - 720) % 1440 for s, _ in nights]
    wakes = [e for _, e in nights]
    spread = max(max(beds) - min(beds), max(wakes) - min(wakes))
    regular = Part("sleep_regular", "регулярность", band(spread, 0, 60, -1, 180), f"разброс отбоя и подъёма {_hm(spread)}, норма до 1 ч")
    return Axis("sleep", "Сон", [duration, regular])


def activity_axis(days: Days) -> Axis:
    """Физическая активность (карточка: силовые 2 раза в неделю от 30 минут; кардио 150–300 мин
    умеренного или 75–150 интенсивного, 1 мин интенсивного = 2 мин умеренного; 8–10 тыс. шагов).
    Если за неделю есть хоть один показатель активности, день без тренировки — это 0 минут,
    а не «нет данных». Шаги — среднее по дням, когда они есть."""
    keys = ("steps", "strength_min", "cardio_moderate_min", "cardio_vigorous_min")
    if not any(k in d for d in days.values() for k in keys):
        return Axis("activity", "Физ. активность", [Part("strength", "силовые", None), Part("cardio", "кардио", None),
                                                    Part("steps", "шаги", None)])
    sessions = sum(1 for d in days.values() if d.get("strength_min", 0) >= 30)
    strength = Part("strength", "силовые", up_to(min(sessions, 2), 2), f"{sessions} из 2 за неделю")
    equiv = sum(_values(days, "cardio_moderate_min")) + 2 * sum(_values(days, "cardio_vigorous_min"))
    cardio = Part("cardio", "кардио", up_to(equiv, 150), f"{_fmt(equiv)} мин (в пересчёте на умеренное) из 150")
    step_vals = _values(days, "steps")
    steps = (Part("steps", "шаги", None) if not step_vals else
             Part("steps", "шаги", up_to(sum(step_vals) / len(step_vals), 8000),
                  f"{_fmt(sum(step_vals) / len(step_vals))} в день из 8000"))
    return Axis("activity", "Физ. активность", [strength, cardio, steps])


def habits_axis(days: Days) -> Axis:
    """Вредные привычки: алкоголь — сумма этанола за неделю (дни без записи — 0, если за неделю
    есть хоть одна запись); курение — хоть одна сигарета за неделю — 0 баллов.
    Курение — часть оси только когда о нём сказано (решение владельца 08.11.2026: он не курит, и подпись
    «не посчитано: курение» только мешала): без записей оно не показывается и не считается «нет данных»;
    стоит написать в кайдзене про сигареты — ось теряет баллы."""
    alc = _values(days, "alcohol_g")
    cig = _values(days, "cigarettes")
    alcohol = (Part("alcohol", "алкоголь", None) if not alc else
               Part("alcohol", "алкоголь", alcohol_score(sum(alc)), f"{_fmt(sum(alc))} г этанола за неделю"))
    parts = [alcohol]
    if cig:
        parts.append(Part("smoking", "курение", 0.0 if sum(cig) > 0 else 100.0,
                          f"{_fmt(sum(cig))} сигарет за неделю" if sum(cig) > 0 else "не курил"))
    return Axis("habits", "Вредные привычки", parts)


def psychology_axis(days: Days) -> Axis:
    """Психология: средняя самооценка 1–5 за неделю → 0–100 (1 — 0, 5 — 100)."""
    moods = _values(days, "mood")
    if not moods:
        return Axis("psychology", "Психология", [Part("mood", "самочувствие", None)])
    a = sum(moods) / len(moods)
    return Axis("psychology", "Психология", [Part("mood", "самочувствие", (a - 1) / 4 * 100, f"{_fmt(a)} из 5")])


def medicine_axis(med: dict[str, date], today: date) -> Axis:
    """Медицина: визит к терапевту и 5 показателей — каждый «свежий» (не старше года) даёт 100,
    просроченный или ни разу не отмеченный — 0. Ничего не отмечено ни разу — «нет данных»."""
    if not med:
        return Axis("medicine", "Медицина", [Part(k, label, None) for k, (label, _) in MED_ITEMS.items()])
    parts = []
    for key, (label, _) in MED_ITEMS.items():
        last = med.get(key)
        if last is None:
            parts.append(Part(key, label, 0.0, "не отмечено"))
        else:
            fresh = (today - last).days <= MED_FRESH_DAYS
            parts.append(Part(key, label, 100.0 if fresh else 0.0, f"{last:%d.%m.%Y}"))
    return Axis("medicine", "Медицина", parts)


def compute(days: Days, med: dict[str, date], kcal_norm: float | None, end: date) -> HexReport:
    """Шестиугольник за WINDOW_DAYS дней по end включительно. days может содержать и другие дни —
    они отбрасываются."""
    start = end - timedelta(days=WINDOW_DAYS - 1)
    window = {d: v for d, v in days.items() if start <= d <= end}
    by_key = {
        "nutrition": nutrition_axis(window, kcal_norm),
        "sleep": sleep_axis(window),
        "activity": activity_axis(window),
        "habits": habits_axis(window),
        "psychology": psychology_axis(window),
        "medicine": medicine_axis(med, end),
    }
    return HexReport(start, end, [by_key[k] for k, _ in AXES])
