# Python workflow

Installed: Python 3.15 (`python`, `python3`), `uv`, `uvx`, `python -m pip`, and a C compiler with OpenSSL and libffi headers.

- Use the project's own tooling, as shown by its lockfile: `uv.lock` means `uv sync` and `uv run <cmd>`; `poetry.lock` means `uvx poetry install`; `requirements*.txt` means a virtual environment with `uv venv && uv pip install -r requirements.txt`.
- Installing into the global Python with `python -m pip install` is blocked. Work in a project virtual environment (`.venv`) and run tools there or with `uvx <tool>`.
- Respect `requires-python` and `.python-version`. uv downloads another Python version when a project pins one: `uv python install 3.13`.
- For a new project, use `uv init`, add dependencies with `uv add`, and commit `uv.lock`.
- Verify with the project's configured checks, usually `uv run pytest`, `uv run ruff check` and `uv run ruff format --check`, plus `mypy` or `pyright` if configured. Run a tool the project does not install with `uvx`, without adding it as a dependency.
- Never commit `.venv`, `__pycache__` or build output.
