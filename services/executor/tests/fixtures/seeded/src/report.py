"""Seeded fixture (M5c): a shell command built from input."""

import subprocess


def report(name: str) -> None:
    subprocess.run("generate-report " + name, shell=True, check=False)
