"""
Purpose: material lookup for the FEA pipeline, from the same database the Stress Analyst hand-calc tools use (materials.json).
Owns: lookup_material(name, temperature_f) -> MaterialAtTemperature; MaterialDataError when the name or temperature has no data.
Notes: never extrapolates. A temperature outside the room-temperature band and outside the table range stops the run.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

_DATA = json.loads((Path(__file__).with_name("materials.json")).read_text(encoding="utf-8"))
_PROPERTY_KEYS = ("ftu_ksi", "fty_ksi", "e_msi", "nu")


class MaterialDataError(ValueError):
    """The material or temperature has no data in the database."""


@dataclass(frozen=True)
class MaterialAtTemperature:
    key: str
    name: str
    basis: str
    source: str
    temperature_f: float
    temperature_basis: str
    ftu_psi: float
    fty_psi: float
    e_psi: float
    nu: float

    def as_dict(self) -> dict:
        return {
            "key": self.key,
            "name": self.name,
            "basis": self.basis,
            "source": self.source,
            "temperature_f": self.temperature_f,
            "temperature_basis": self.temperature_basis,
            "ftu_psi": self.ftu_psi,
            "fty_psi": self.fty_psi,
            "e_psi": self.e_psi,
            "nu": self.nu,
        }


def _normalize(text: str) -> str:
    return re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9]+", "-", text.lower()))


def _find_key(name: str) -> str:
    wanted = _normalize(name)
    materials = _DATA["materials"]
    if wanted in materials:
        return wanted
    for key, entry in materials.items():
        names = [entry["name"], *entry.get("aliases", [])]
        if any(_normalize(candidate) == wanted for candidate in names):
            return key
    known = ", ".join(sorted(entry["name"] for entry in materials.values()))
    raise MaterialDataError(f"No material named '{name}' in the Stress Analyst database. Known materials: {known}.")


def _row_values(row: dict, key: str) -> tuple[float, ...]:
    missing = [prop for prop in _PROPERTY_KEYS if prop not in row]
    if missing:
        raise MaterialDataError(f"Material '{key}' at {row['temp_f']} F is missing {', '.join(missing)}.")
    return tuple(float(row[prop]) for prop in _PROPERTY_KEYS)


def lookup_material(name: str, temperature_f: float) -> MaterialAtTemperature:
    key = _find_key(name)
    entry = _DATA["materials"][key]
    table = sorted(entry["table"], key=lambda row: row["temp_f"])
    band_low, band_high = _DATA["room_temperature_band_f"]
    room_rows = [row for row in table if row["temp_f"] == 70]

    if band_low <= temperature_f <= band_high and room_rows:
        values = _row_values(room_rows[0], key)
        basis = f"room-temperature properties (70 F row, used unchanged from {band_low} to {band_high} F)"
    else:
        low_rows = [row for row in table if row["temp_f"] <= temperature_f]
        high_rows = [row for row in table if row["temp_f"] >= temperature_f]
        if not low_rows or not high_rows:
            covered = f"{table[0]['temp_f']} to {table[-1]['temp_f']} F" if len(table) > 1 else f"{band_low} to {band_high} F"
            raise MaterialDataError(
                f"{entry['name']} has no property data at {temperature_f} F (the database covers {covered}). "
                "The pipeline does not extrapolate; add temperature rows from our own data to run this case."
            )
        low, high = low_rows[-1], high_rows[0]
        low_values, high_values = _row_values(low, key), _row_values(high, key)
        if low["temp_f"] == high["temp_f"]:
            values = low_values
        else:
            weight = (temperature_f - low["temp_f"]) / (high["temp_f"] - low["temp_f"])
            values = tuple(a + weight * (b - a) for a, b in zip(low_values, high_values))
        basis = f"interpolated between the {low['temp_f']} F and {high['temp_f']} F rows"

    ftu_ksi, fty_ksi, e_msi, nu = values
    return MaterialAtTemperature(
        key=key,
        name=entry["name"],
        basis=entry["basis"],
        source=entry["source"],
        temperature_f=float(temperature_f),
        temperature_basis=basis,
        ftu_psi=ftu_ksi * 1000.0,
        fty_psi=fty_ksi * 1000.0,
        e_psi=e_msi * 1.0e6,
        nu=nu,
    )
