"""Aether cross-service contracts (generated from packages/contracts/schemas).

Serialize with ``model.model_dump(mode="json", by_alias=True, exclude_none=True)`` so that
field names match the camelCase wire format.
"""

from aether_contracts.models import *  # noqa: F403
from aether_contracts.models import BaseModel as _BaseModel


def to_wire(model: _BaseModel) -> dict:
    """Serialize a contract model to its JSON wire representation."""
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)
