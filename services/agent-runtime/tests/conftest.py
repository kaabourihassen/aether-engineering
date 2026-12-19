from __future__ import annotations

import pytest
from runtime_fakes import fixture_output


@pytest.fixture
def pm_plan() -> str:
    return fixture_output("ProjectPlan")
