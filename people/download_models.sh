#!/bin/bash
# Fetch the AI models into models/ (same as download_models.py, which also runs on Windows).
cd "$(dirname "$0")" && exec ./venv/bin/python download_models.py
