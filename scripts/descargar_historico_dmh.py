#!/usr/bin/env python3
"""
Descarga única del histórico diario completo del Río Paraguay desde la DMH
usando el formulario por rango de fechas (`vermascalendario.php`) en bloques de 10 años.

Uso:
    python3 scripts/descargar_historico_dmh.py
    python3 scripts/descargar_historico_dmh.py --station asuncion --force
"""

from __future__ import annotations

import argparse
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

URL_CALENDARIO = (
    "https://www.meteorologia.gov.py/nivel-rio/vermascalendario.php"
    "?estacion={code}&fechadesde={desde}&fechahasta={hasta}"
)

BASE_DIR = Path(__file__).resolve().parent.parent
JSON_PATH = BASE_DIR / "data" / "datos_rio_paraguay.json"
HIST_DIR = BASE_DIR / "data" / "historico"

MIN_YEAR = 1900
CHUNK_YEARS = 10
RECENT_DAYS_SUMMARY = 90


def fetch_html(url: str, timeout: int = 35, retries: int = 3) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "MonitorRioParaguayDMH/1.2 (+https://github.com/Martino1972/monitor-rio-paraguay)",
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
    )
    ctx = ssl.create_default_context()
    waits = (4, 12, 25)
    last_exc: Exception | None = None

    for attempt in range(1, retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                raw = resp.read()
                charset = resp.headers.get_content_charset() or "utf-8"
                return raw.decode(charset, errors="replace")
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if 400 <= exc.code < 500 and exc.code != 429:
                raise
            print(f"    Aviso: HTTP {exc.code} (intento {attempt}/{retries})", file=sys.stderr)
        except (urllib.error.URLError, TimeoutError, ssl.SSLError, OSError) as exc:
            last_exc = exc
            print(f"    Aviso: error red/SSL (intento {attempt}/{retries}): {exc}", file=sys.stderr)

        if attempt < retries:
            time.sleep(waits[min(attempt - 1, len(waits) - 1)])

    assert last_exc is not None
    raise last_exc


def parse_php_vars(html: str) -> list[tuple[str, float]]:
    m = re.search(r"var\s+php_vars\s*=\s*(\{.*?\});", html, re.DOTALL)
    if not m:
        return []
    try:
        payload = json.loads(m.group(1))
    except json.JSONDecodeError:
        return []

    cats = payload.get("categories") or []
    data = payload.get("data") or []
    out: list[tuple[str, float]] = []
    for raw_date, raw_val in zip(cats, data):
        if not isinstance(raw_date, str) or raw_val is None or raw_val == "":
            continue
        iso = raw_date.strip()[:10]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", iso):
            dm = re.match(r"^(\d{2})[-/](\d{2})[-/](\d{4})$", iso)
            if not dm:
                continue
            iso = f"{dm.group(3)}-{dm.group(2)}-{dm.group(1)}"
        try:
            val = round(float(raw_val), 2)
        except (TypeError, ValueError):
            continue
        out.append((iso, val))
    return out


def write_json_atomic(path: Path, payload: dict, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        content = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    else:
        content = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        f.write(content)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_path, path)


def download_station_history(est: dict, existing_series: list[list], end_date: datetime) -> dict:
    sid = est["id"]
    code = str(est["dmh_code"])
    nombre = est["nombre"]

    # Conservar hitos etiquetados previos (por ejemplo crecidas seculares)
    hito_dates: set[str] = set()
    by_date: dict[str, list] = {}
    for item in existing_series:
        if len(item) >= 2:
            iso = item[0]
            val = round(float(item[1]), 2)
            origen = item[2] if len(item) > 2 else "dmh"
            if origen == "hito":
                hito_dates.add(iso)
                by_date[iso] = [iso, val, "hito"]
            elif origen == "dmh":
                by_date[iso] = [iso, val]

    # Recorrer bloques de 10 años desde el presente hacia atrás
    end_year = end_date.year
    empty_blocks_in_a_row = 0
    chunks_fetched = 0
    dmh_points_fetched = 0

    y_to = end_year
    while y_to >= MIN_YEAR:
        y_from = max(MIN_YEAR, y_to - CHUNK_YEARS + 1)
        d_from = f"01-01-{y_from}"
        d_to = end_date.strftime("%d-%m-%Y") if y_to == end_year else f"31-12-{y_to}"
        url = URL_CALENDARIO.format(code=code, desde=d_from, hasta=d_to)

        if chunks_fetched > 0:
            time.sleep(0.35)
        t0 = time.time()
        html = fetch_html(url)
        pts = parse_php_vars(html)
        dt = time.time() - t0
        chunks_fetched += 1

        if pts:
            empty_blocks_in_a_row = 0
            dmh_points_fetched += len(pts)
            for iso, val in pts:
                if iso in hito_dates:
                    by_date[iso] = [iso, val, "hito"]
                else:
                    by_date[iso] = [iso, val]
            print(f"    {y_from}–{y_to}: {len(pts):5d} días ({dt:.1f}s)", flush=True)
        else:
            empty_blocks_in_a_row += 1
            print(f"    {y_from}–{y_to}:     0 días ({dt:.1f}s)", flush=True)
            # Detener tras 2 décadas consecutivas vacías (20 años sin datos)
            if empty_blocks_in_a_row >= 2 and dmh_points_fetched > 0:
                break

        y_to = y_from - 1

    ordered = sorted(by_date.values(), key=lambda x: x[0])
    payload = {
        "id": sid,
        "nombre": nombre,
        "dmh_code": code,
        "inicio": ordered[0][0] if ordered else None,
        "fin": ordered[-1][0] if ordered else None,
        "total": len(ordered),
        "series": ordered,
    }
    return payload


def trim_summary_series(full_series: list[list], cutoff_iso: str) -> list[list]:
    """Mantiene últimos ~90 días + hitos históricos en el JSON liviano de portada."""
    out = []
    for item in full_series:
        iso = item[0]
        is_hito = len(item) >= 3 and item[2] == "hito"
        if is_hito or iso >= cutoff_iso:
            out.append([iso, item[1], "hito" if is_hito else "dmh"])
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Descarga histórico diario completo de la DMH.")
    ap.add_argument("--station", help="ID de una sola estación (ej. asuncion)")
    ap.add_argument("--force", action="store_true", help="Re-descargar aunque ya exista data/historico/<id>.json")
    args = ap.parse_args()

    with JSON_PATH.open("r", encoding="utf-8") as f:
        db = json.load(f)

    tz_py = timezone(timedelta(hours=-3))
    ahora = datetime.now(tz_py)
    cutoff_iso = (ahora - timedelta(days=RECENT_DAYS_SUMMARY)).strftime("%Y-%m-%d")

    HIST_DIR.mkdir(parents=True, exist_ok=True)
    series_map = db.setdefault("series_historicas", {})

    targets = [
        e for e in db.get("estaciones", [])
        if e.get("dmh_code") and (not args.station or e["id"] == args.station)
    ]
    if not targets:
        print("No se encontraron estaciones con dmh_code para descargar.", file=sys.stderr)
        return 1

    print(f"Iniciando descarga histórica para {len(targets)} estación(es)...", flush=True)
    grand_total = 0

    for idx, est in enumerate(targets, 1):
        sid = est["id"]
        hist_file = HIST_DIR / f"{sid}.json"
        if hist_file.exists() and not args.force:
            with hist_file.open("r", encoding="utf-8") as f:
                existing_payload = json.load(f)
            print(f"[{idx}/{len(targets)}] {est['nombre']}: ya existe ({existing_payload.get('total', 0)} días), omitiendo (usá --force para rehacer).", flush=True)
            est["historico_inicio"] = existing_payload.get("inicio")
            est["historico_fin"] = existing_payload.get("fin")
            est["historico_total"] = existing_payload.get("total", 0)
            series_map[sid] = trim_summary_series(existing_payload.get("series", []), cutoff_iso)
            grand_total += est["historico_total"]
            continue

        print(f"[{idx}/{len(targets)}] {est['nombre']} (code={est['dmh_code']})...", flush=True)
        payload = download_station_history(est, series_map.get(sid, []), ahora)
        write_json_atomic(hist_file, payload, compact=True)

        est["historico_inicio"] = payload["inicio"]
        est["historico_fin"] = payload["fin"]
        est["historico_total"] = payload["total"]
        series_map[sid] = trim_summary_series(payload["series"], cutoff_iso)
        grand_total += payload["total"]
        size_kb = hist_file.stat().st_size / 1024
        print(
            f"  => Guardado {hist_file.name}: {payload['total']} días "
            f"({payload['inicio']} .. {payload['fin']}, {size_kb:.1f} KB)",
            flush=True,
        )

    db["metadata"]["historico_separado"] = True
    db["metadata"]["actualizado_iso"] = ahora.isoformat(timespec="seconds")
    write_json_atomic(JSON_PATH, db, compact=False)
    print(f"\nListo. Total acumulado en historico/: {grand_total} registros diarios.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
