"""Поиск КБЖУ через Tavily: разбор ответа, ошибки, извлечение моделью, слабое совпадение,
запоминание и команда /addfood. Сеть и Telegram заглушены (SPEC 5.3, 7.3)."""
from datetime import date

import aiohttp
import pytest

from redhead.bot.food_texts import meal_card
from redhead.food.base import FoodBase, seed_foods
from redhead.food.calc import Nutrients
from redhead.food.estimate import (FoodEstimator, LLMEstimate, PARSE_PROMPT, WebKBJU,
                                web_evidence_text)
from redhead.food.parse import ParsedItem
from redhead.food.service import FoodService
from redhead.food.websearch import WebEvidence, WebSearchClient, WebSource, domain_of, parse_response
from redhead.settings_repo import Settings
from tests.test_food_service import FakeLLM

NAME = "Кругетсы Горячая штучка"
FALLBACK_1 = "Экзо-батончик Горячая штучка"
FALLBACK_2 = "Крем-суп краб Горячая штучка"


def payload(answer: str = "В 100 г продукта 320 ккал, белки 8 г, жиры 12 г, углеводы 40 г.") -> dict:
    """Ответ Tavily в формате официальной документации."""
    return {"answer": answer, "results": [
        {"title": "Кругетсы Горячая штучка — пищевая ценность", "url": "https://shop.ru/k",
         "content": "320 ккал, Б 8, Ж 12, У 40 на 100 г", "score": 0.9},
        {"title": "Другой продукт", "url": "https://www.other.ru/x", "content": "не о том", "score": 0.4},
    ]}


def evidence(answer: str | None = None) -> WebEvidence:
    got = parse_response(payload(answer)) if answer is not None else parse_response(payload())
    assert got is not None
    return got


def good_web(name: str = NAME) -> WebKBJU:
    return WebKBJU(found=True, name=name, kcal=320, protein=8, fat=12, carbs=40,
                   url="https://shop.ru/k")


def fetch_answer(value=None, error=None):
    """Заглушка HTTP: считает вызовы и возвращает JSON либо бросает ошибку."""
    calls = []

    async def fetch(body: dict, headers: dict):
        calls.append((body, headers))
        if error is not None:
            raise error
        return value

    return fetch, calls


def test_parse_response_extracts_answer_and_domains():
    got = parse_response(payload())
    assert got is not None and got.answer.startswith("В 100 г")
    assert got.sources[0].domain == "shop.ru"
    assert "Кругетсы" in got.sources[0].text
    assert got.sources[1].domain == "other.ru"  # www убран
    assert len(got.sources) == 2
    assert domain_of("https://www.shop.ru/a") == "shop.ru"
    assert parse_response({}) is None
    assert parse_response({"results": []}) is None
    assert parse_response("мусор") is None


async def test_web_client_params_cache_and_missing_key():
    fetch, calls = fetch_answer(payload())
    web = WebSearchClient("tvly-test", fetch=fetch)
    assert await web.search(NAME) is not None
    assert await web.search(NAME) is not None
    assert len(calls) == 1  # второй раз из кэша
    body, headers = calls[0]
    assert body == {"query": NAME, "max_results": 5, "search_depth": "basic", "include_answer": "basic",
                    "topic": "general", "country": "russia", "language": "ru"}
    assert headers == {"Authorization": "Bearer tvly-test"}
    await web.close()

    no_key_fetch, no_key_calls = fetch_answer(payload())
    disabled = WebSearchClient("", fetch=no_key_fetch)
    assert not disabled.configured and await disabled.search(NAME) is None
    assert no_key_calls == []
    await disabled.close()


class FakeResp:
    def __init__(self, status: int, headers: dict[str, str] | None = None) -> None:
        self.status = status
        self.headers = headers or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class FakeSession:
    closed = False

    def __init__(self, resp: FakeResp) -> None:
        self.resp = resp

    def post(self, *args, **kwargs):
        return self.resp

    async def close(self) -> None:
        self.closed = True


@pytest.mark.parametrize("status", [401, 429, 432, 500])
async def test_web_client_error_codes_return_none(status):
    web = WebSearchClient("tvly-test")
    web._session = FakeSession(FakeResp(status, {"Retry-After": "5"}))
    assert await web.search(f"Продукт {status}") is None
    await web.close()


async def test_web_client_network_error_returns_none():
    fetch, _ = fetch_answer(error=aiohttp.ClientError("нет сети"))
    web = WebSearchClient("tvly-test", fetch=fetch)
    assert await web.search("Случайный продукт") is None
    await web.close()


@pytest.fixture
async def web_ready():
    fetch, calls = fetch_answer(payload())
    web = WebSearchClient("tvly-test", fetch=fetch)
    yield web, calls
    await web.close()


async def test_estimate_uses_web_with_domain_label(db, web_ready):
    await seed_foods(db)
    web, calls = web_ready
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    llm = FakeLLM(answers={("WebKBJU", web_evidence_text(evidence())): good_web()})
    est = FoodEstimator(db, base, llm, settings.lock, web=web)
    pos = (await est.estimate_items([ParsedItem(NAME, 100, "g")]))[0]

    assert pos.source == "web" and pos.source_url == "shop.ru"
    assert pos.nutrients == Nutrients(320, 8, 12, 40)
    assert len(calls) == 1 and calls[0][0]["query"].startswith(NAME)
    assert ("WebKBJU", web_evidence_text(evidence())) in llm.calls

    svc = FoodService(db, settings, base, est)
    meal = await svc.create_meal(1, f"{NAME} 100 г", after_meal=True)
    card = meal_card(meal, await svc.summary(date.fromisoformat(meal.local_date)), "UTC")
    assert "🔎 из интернета: shop.ru" in card


async def test_weak_match_goes_to_web_but_strong_stays_offline(db, web_ready):
    await seed_foods(db)
    web, calls = web_ready
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    llm = FakeLLM(answers={("WebKBJU", web_evidence_text(evidence())): good_web("Гречка варёная")})
    est = FoodEstimator(db, base, llm, settings.lock, web=web)

    weak = "Гречка варёная Горячая штучка"
    assert (await base.lookup(weak)).how == "partial"
    pos = (await est.estimate_items([ParsedItem(weak, 150, "g")]))[0]
    assert pos.source == "web" and pos.nutrients == Nutrients(480, 12, 18, 60)
    assert len(calls) == 1

    strong = (await est.estimate_items([ParsedItem("гречку", 150, "g")]))[0]
    assert strong.source == "base" and len(calls) == 1  # сеть не дёргали


async def test_invalid_and_not_found_web_data_fall_back_to_llm(db):
    await seed_foods(db)
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    ev1, ev2 = evidence(f"Данные {FALLBACK_1}"), evidence(f"Данные {FALLBACK_2}")
    bad = WebKBJU(found=True, name=FALLBACK_1, kcal=800, protein=8, fat=12, carbs=40,
                  url="https://shop.ru/k")  # 4Б+9Ж+4У = 320, расход явно больше 30%
    llm = FakeLLM(answers={
        ("WebKBJU", web_evidence_text(ev1)): bad,
        ("WebKBJU", web_evidence_text(ev2)): WebKBJU(found=False),
        ("LLMEstimate", FALLBACK_1): LLMEstimate(kcal=250, p=6, f=8, c=35),
        ("LLMEstimate", FALLBACK_2): LLMEstimate(kcal=260, p=7, f=9, c=36),
    })
    calls = []

    # Разные запросы → разные ответы поиска, чтобы проверить оба fallback-сценария
    async def two_answers(body, headers):
        calls.append((body, headers))
        answer = f"Данные {FALLBACK_2}" if FALLBACK_2 in body["query"] else f"Данные {FALLBACK_1}"
        return payload(answer)

    web = WebSearchClient("tvly-test", fetch=two_answers)
    est = FoodEstimator(db, base, llm, settings.lock, web=web)

    p1 = (await est.estimate_items([ParsedItem(FALLBACK_1, None, "g")]))[0]
    p2 = (await est.estimate_items([ParsedItem(FALLBACK_2, None, "g")]))[0]
    assert (p1.source, p1.per100.kcal) == ("llm", 250)
    assert (p2.source, p2.per100.kcal) == ("llm", 260)
    assert len(calls) >= 2
    assert ("LLMEstimate", FALLBACK_1) in llm.calls and ("LLMEstimate", FALLBACK_2) in llm.calls
    assert "бренд" in PARSE_PROMPT and "сохраняй" in PARSE_PROMPT  # fallback не теряет марку
    await web.close()


async def test_no_key_skips_web_step(db):
    await seed_foods(db)
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    llm = FakeLLM(answers={("LLMEstimate", FALLBACK_1): LLMEstimate(kcal=250, p=6, f=8, c=35)})
    fetch, calls = fetch_answer(payload())
    web = WebSearchClient("", fetch=fetch)
    est = FoodEstimator(db, base, llm, settings.lock, web=web)
    pos = (await est.estimate_items([ParsedItem(FALLBACK_1, None, "g")]))[0]
    assert pos.source == "llm" and calls == []
    await web.close()


async def test_web_position_can_be_remembered(db, web_ready):
    await seed_foods(db)
    web, calls = web_ready
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    llm = FakeLLM(answers={("WebKBJU", web_evidence_text(evidence())): good_web()})
    est = FoodEstimator(db, base, llm, settings.lock, web=web)
    svc = FoodService(db, settings, base, est)

    meal = await svc.create_meal(1, f"{NAME} 100 г", after_meal=True)
    saved = await svc.remember(meal.entries[0].id)
    assert saved is not None and saved.name == NAME and saved.source == "user"
    assert (saved.kcal, saved.p, saved.f, saved.c) == (320, 8, 12, 40)

    again = await svc.create_meal(1, f"{NAME} 100 г", after_meal=True)
    assert again.entries[0].pos.source == "base" and len(calls) == 1  # теперь без сети
