"""
tracker.py
----------
Orchestrates the whole run:
  1. Read config.yaml
  2. For every (provider x query) combination, call the LLM
  3. Run citation detection on the response
  4. Write a raw results CSV (one row per provider+query)
  5. Write a scorecard CSV (one row per provider, aggregated)
  6. Write a keywords CSV (one row per query: which providers cited the
     brand for it, and which brand terms they used)
"""

import csv
import os
import time
from datetime import datetime

import yaml

from citation_tracker.detector import analyze_response
from citation_tracker.providers import PROVIDER_FUNCTIONS, get_api_key


def load_config(path: str = "config.yaml") -> dict:
    with open(path, "r") as f:
        return yaml.safe_load(f)


def run(config_path: str = "config.yaml", output_dir: str = "reports", sleep_between_calls: float = 3.0):
    """CLI entry point — reads config.yaml from disk, then delegates to run_from_config."""
    config = load_config(config_path)
    return run_from_config(config, output_dir=output_dir, sleep_between_calls=sleep_between_calls)


def run_from_config(config: dict, output_dir: str = "reports", sleep_between_calls: float = 3.0,
                     progress_callback=None):
    """
    Same pipeline as run(), but takes a config dict directly instead of a
    file path. Lets a UI (dashboard, notebook, etc.) build the config in
    memory — brand, competitors, queries, providers, models — without ever
    writing config.yaml to disk.

    progress_callback(provider, query, row_dict) is called after each
    query completes, so a live dashboard can stream results in as they
    arrive instead of waiting for the whole run to finish.
    """
    brand_name = config["brand"]["name"]
    brand_aliases = config["brand"].get("aliases", [])
    competitors = config.get("competitors", [])
    queries = config["queries"]
    providers_enabled = config.get("providers", {})
    models = config.get("models", {})

    os.makedirs(output_dir, exist_ok=True)
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    raw_path = os.path.join(output_dir, f"raw_results_{timestamp}.csv")
    scorecard_path = os.path.join(output_dir, f"scorecard_{timestamp}.csv")
    keywords_path = os.path.join(output_dir, f"keywords_{timestamp}.csv")

    raw_rows = []
    skipped_providers = []

    for provider_name, enabled in providers_enabled.items():
        if not enabled:
            continue
        api_key = get_api_key(provider_name)
        if not api_key:
            skipped_providers.append(provider_name)
            print(f"[skip] {provider_name}: no API key found in .env — skipping.")
            continue

        query_fn = PROVIDER_FUNCTIONS[provider_name]
        model = models.get(provider_name, "")

        for query in queries:
            print(f"[query] {provider_name} <- \"{query}\"")
            try:
                response_text = query_fn(query, model, api_key)
            except Exception as e:
                print(f"  [error] {provider_name} failed on \"{query}\": {e}")
                error_row = {
                    "timestamp": timestamp,
                    "provider": provider_name,
                    "query": query,
                    "brand_mentioned": "ERROR",
                    "mention_count": "",
                    "first_position_pct": "",
                    "competitors_mentioned": "",
                    "cited_terms": "",
                    "snippet": str(e)[:200],
                    "response_length_chars": "",
                }
                raw_rows.append(error_row)
                if progress_callback:
                    progress_callback(provider_name, query, error_row)
                continue

            analysis = analyze_response(response_text, brand_name, brand_aliases, competitors)
            row = {
                "timestamp": timestamp,
                "provider": provider_name,
                "query": query,
                **analysis,
            }
            raw_rows.append(row)
            if progress_callback:
                progress_callback(provider_name, query, row)

            time.sleep(sleep_between_calls)  # be polite to rate limits

    _write_raw_csv(raw_path, raw_rows)
    _write_scorecard_csv(scorecard_path, raw_rows, providers_enabled)
    _write_keywords_csv(keywords_path, raw_rows, queries)

    print("\n=== DONE ===")
    print(f"Raw results:  {raw_path}")
    print(f"Scorecard:    {scorecard_path}")
    print(f"Keywords:     {keywords_path}")
    if skipped_providers:
        print(f"Skipped (no API key): {', '.join(skipped_providers)}")

    return raw_path, scorecard_path


def _write_raw_csv(path: str, rows: list):
    fieldnames = [
        "timestamp", "provider", "query", "brand_mentioned", "mention_count",
        "first_position_pct", "cited_terms", "competitors_mentioned", "snippet", "response_length_chars",
    ]
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow(row)


def _write_scorecard_csv(path: str, rows: list, providers_enabled: dict):
    fieldnames = [
        "provider", "queries_tested", "times_cited", "citation_rate_pct",
        "avg_first_position_pct", "brand_terms_cited", "top_competitors_seen",
    ]
    scorecard_rows = []

    for provider_name in providers_enabled:
        provider_rows = [r for r in rows if r["provider"] == provider_name and r["brand_mentioned"] != "ERROR"]
        if not provider_rows:
            continue

        queries_tested = len(provider_rows)
        cited_rows = [r for r in provider_rows if r["brand_mentioned"] is True]
        times_cited = len(cited_rows)
        citation_rate = round((times_cited / queries_tested) * 100, 1) if queries_tested else 0

        positions = [r["first_position_pct"] for r in cited_rows if r["first_position_pct"] is not None]
        avg_position = round(sum(positions) / len(positions), 1) if positions else ""

        competitor_mentions = {}
        for r in provider_rows:
            comps = r.get("competitors_mentioned", "")
            if comps:
                for c in comps.split(", "):
                    competitor_mentions[c] = competitor_mentions.get(c, 0) + 1
        top_competitors = ", ".join(
            f"{name} ({count})" for name, count in sorted(competitor_mentions.items(), key=lambda x: -x[1])[:3]
        )

        brand_terms_cited = _format_counts(_sum_term_counts(cited_rows))

        scorecard_rows.append({
            "provider": provider_name,
            "queries_tested": queries_tested,
            "times_cited": times_cited,
            "citation_rate_pct": citation_rate,
            "avg_first_position_pct": avg_position,
            "brand_terms_cited": brand_terms_cited,
            "top_competitors_seen": top_competitors,
        })

    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for row in scorecard_rows:
            writer.writerow(row)


def _sum_term_counts(rows: list) -> dict:
    """Add up the per-row "Term (n), Term (n)" cited_terms strings."""
    totals = {}
    for r in rows:
        for part in (r.get("cited_terms") or "").split(", "):
            if not part:
                continue
            term, _, count = part.rpartition(" (")
            totals[term] = totals.get(term, 0) + int(count.rstrip(")"))
    return totals


def _format_counts(counts: dict) -> str:
    return ", ".join(f"{k} ({v})" for k, v in sorted(counts.items(), key=lambda x: -x[1]))


def _write_keywords_csv(path: str, rows: list, queries: list):
    """One row per query (keyword): which providers cited the brand for it,
    how many total mentions, and which brand terms / competitors appeared."""
    fieldnames = [
        "query", "providers_tested", "providers_citing", "providers_not_citing",
        "citation_rate_pct", "total_mentions", "brand_terms_cited", "competitors_seen",
    ]
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for query in queries:
            q_rows = [r for r in rows if r["query"] == query and r["brand_mentioned"] != "ERROR"]
            if not q_rows:
                continue
            cited = [r for r in q_rows if r["brand_mentioned"] is True]
            comp_counts = {}
            for r in q_rows:
                for c in (r.get("competitors_mentioned") or "").split(", "):
                    if c:
                        comp_counts[c] = comp_counts.get(c, 0) + 1
            writer.writerow({
                "query": query,
                "providers_tested": len(q_rows),
                "providers_citing": ", ".join(r["provider"] for r in cited),
                "providers_not_citing": ", ".join(r["provider"] for r in q_rows if r["brand_mentioned"] is not True),
                "citation_rate_pct": round(len(cited) / len(q_rows) * 100, 1),
                "total_mentions": sum(int(r["mention_count"] or 0) for r in q_rows),
                "brand_terms_cited": _format_counts(_sum_term_counts(cited)),
                "competitors_seen": _format_counts(comp_counts),
            })
