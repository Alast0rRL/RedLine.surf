"""Расчёты КБЖУ и дневных норм (SPEC 7.3).

Округление (SPEC 7.3, как в kaizen-tools/add_food.py): ккал — до целого, Б/Ж/У — до 0,1,
«половина вверх» (2,5 → 3; у встроенного round() «банковское» округление: round(2.5) == 2).
Итоги дня — сумма уже округлённых позиций: так числа в боте, в таблице и в ежедневной
заметке сходятся между собой.
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal


def round_half_up(value: float, digits: int = 0) -> float:
    """Округление «половина вверх». Через str(): иначе 0.15 как двоичное число = 0.1499999…"""
    q = Decimal(1).scaleb(-digits)
    return float(Decimal(str(value)).quantize(q, rounding=ROUND_HALF_UP))


@dataclass(frozen=True)
class Nutrients:
    kcal: int
    p: float
    f: float
    c: float

    def __add__(self, other: "Nutrients") -> "Nutrients":
        # Сумму тоже округляем: 0.1 + 0.2 в двоичной арифметике — 0.30000000000000004
        return Nutrients(self.kcal + other.kcal, round_half_up(self.p + other.p, 1),
                         round_half_up(self.f + other.f, 1), round_half_up(self.c + other.c, 1))


ZERO = Nutrients(0, 0.0, 0.0, 0.0)


def for_grams(kcal100: float, p100: float, f100: float, c100: float, grams: float) -> Nutrients:
    """КБЖУ порции: значение на 100 г × граммы / 100, с округлением по правилу выше."""
    k = grams / 100
    return Nutrients(int(round_half_up(kcal100 * k)), round_half_up(p100 * k, 1),
                     round_half_up(f100 * k, 1), round_half_up(c100 * k, 1))


# ------------------------------------------------------------------ нормы

# Калорийность 1 г белка, жира и углеводов (коэффициенты Этуотера) — для расчёта углеводов
# как «остатка» нормы после белков и жиров
KCAL_PER_G_PROTEIN = 4
KCAL_PER_G_FAT = 9
KCAL_PER_G_CARB = 4


@dataclass(frozen=True)
class Profile:
    """Профиль владельца из настроек (/settings). Значения меняются, в коде их нет (SPEC 16 п. 4)."""
    sex: str             # m | f
    age: int             # лет
    height_cm: float
    weight_kg: float
    activity: float      # коэффициент активности (PAL): 1.2 — сидячий образ жизни
    deficit_pct: float   # дефицит калорий для похудения, %: в v1 было 20
    protein_per_kg: float  # белки, г на 1 кг веса
    fat_per_kg: float      # жиры, г на 1 кг веса


@dataclass(frozen=True)
class Norms:
    kcal: int
    # БЖУ — None, если норма ккал задана вручную, а профиль (пол, возраст, рост, вес) не заполнен:
    # без веса граммы белков и жиров не посчитать, показываем только ккал
    p: float | None
    f: float | None
    c: float | None


def bmr_mifflin(sex: str, weight_kg: float, height_cm: float, age: int) -> float:
    """Основной обмен по формуле Mifflin-St Jeor (как в v1, app/engine.py):
    мужчины: 10×вес + 6,25×рост − 5×возраст + 5; женщины: то же − 161."""
    return 10 * weight_kg + 6.25 * height_cm - 5 * age + (5 if sex == "m" else -161)


def daily_norms(pr: Profile) -> Norms:
    """Дневные нормы.

    ккал = основной обмен × активность × (1 − дефицит/100). В v1 так же: BMR × PAL × 0,8.
    Белки и жиры — граммы на кг веса (решение владельца 01.11.2026: БЖУ тоже считаем).
    Углеводы — что осталось от нормы ккал после белков и жиров: (ккал − 4·Б − 9·Ж) / 4, не меньше 0.
    """
    kcal = int(round_half_up(bmr_mifflin(pr.sex, pr.weight_kg, pr.height_cm, pr.age)
                             * pr.activity * (1 - pr.deficit_pct / 100)))
    p = round_half_up(pr.weight_kg * pr.protein_per_kg, 1)
    f = round_half_up(pr.weight_kg * pr.fat_per_kg, 1)
    return Norms(kcal, p, f, _carbs_left(kcal, p, f))


def _carbs_left(kcal: int, p: float, f: float) -> float:
    """Углеводы — остаток нормы ккал после белков и жиров: (ккал − 4·Б − 9·Ж) / 4, не меньше 0."""
    return max(0.0, round_half_up((kcal - KCAL_PER_G_PROTEIN * p - KCAL_PER_G_FAT * f) / KCAL_PER_G_CARB, 1))


def manual_norms(kcal: int, pr: Profile | None) -> Norms:
    """Норма ккал, заданная владельцем вручную в /settings, вместо расчёта по формуле.

    Белки и жиры по-прежнему из профиля (г на кг веса), углеводы — остаток уже от ручной нормы.
    Профиль не заполнен — БЖУ нет (None), учитываются только ккал.
    """
    if pr is None:
        return Norms(kcal, None, None, None)
    n = daily_norms(pr)
    return Norms(kcal, n.p, n.f, _carbs_left(kcal, n.p, n.f))


def fmt_num(value: float) -> str:
    """Число для показа: 12.0 → «12», 12.5 → «12,5» (десятичная запятая, как принято в интерфейсе)."""
    if float(value).is_integer():
        return str(int(value))
    return f"{value:.1f}".replace(".", ",")
