"""The Pydantic models must agree with the Ajv validators on the shared fixtures."""

import json
from pathlib import Path

import aether_contracts as c
import pytest
from pydantic import ValidationError

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[2] / "fixtures" / "contract-fixtures.json").read_text(encoding="utf-8")
)


def _model(name: str):
    return getattr(c, name)


@pytest.mark.parametrize("fx", FIXTURES["valid"], ids=lambda f: f["contract"])
def test_valid_fixture_round_trips(fx: dict) -> None:
    cls = _model(fx["contract"])
    model = cls.model_validate(fx["payload"])
    # Semantic round trip (datetimes may re-serialise as "...Z" instead of "...000Z": same instant).
    assert cls.model_validate(c.to_wire(model)) == model
    assert set(c.to_wire(model)) == set(fx["payload"])


@pytest.mark.parametrize("fx", FIXTURES["invalid"], ids=lambda f: f"{f['contract']}: {f['reason']}")
def test_invalid_fixture_rejected(fx: dict) -> None:
    with pytest.raises(ValidationError):
        _model(fx["contract"]).model_validate(fx["payload"])
