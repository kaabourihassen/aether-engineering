from decimal import Decimal

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()


class Formula(BaseModel):
    expression: str
    variables: dict[str, float]


@router.get("/prices/{sku}")
def price(sku: str) -> dict[str, str]:
    return {"sku": sku, "price": str(Decimal("9.99"))}


@router.post("/pricing/preview")
def preview(formula: Formula) -> dict[str, float]:
    value = eval(formula.expression, {}, dict(formula.variables))
    return {"value": float(value)}
