#!/usr/bin/env python3
"""
Actualizador automático de la base de datos del Monitor Hidrológico — Río Paraguay (DMH).
Usa únicamente la biblioteca estándar de Python 3 (no requiere pip install).

Uso:
    python3 scripts/actualizar_dmh.py

Qué hace:
1. Descarga la tabla de estaciones convencionales del Río Paraguay desde la DMH (con reintentos).
2. Detecta automáticamente los enlaces de detalle diario (`vermas_convencional.php?code=...`)
   de cada estación para recuperar registros diarios recientes en toda la cuenca, no solo Asunción.
3. Fusiona el historial por fecha sin perder datos previos ni degradar hitos históricos.
4. Solo reescribe data/datos_rio_paraguay.json si cambiaron datos reales (evita commits vacíos),
   usando escritura atómica (archivo temporal + reemplazo).
"""

from __future__ import annotations

import copy
import json
import os
import re
import ssl
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path

URL_CONVENCIONALES = "https://www.meteorologia.gov.py/nivel-rio/indexconvencional.php"
URL_DETALLE_BASE = "https://www.meteorologia.gov.py/nivel-rio/vermas_convencional.php?code="

BASE_DIR = Path(__file__).resolve().parent.parent
JSON_PATH = BASE_DIR / "data" / "datos_rio_paraguay.json"


class TableParser(HTMLParser):
    """Extractor de tablas HTML que conserva texto y enlaces/atributos por fila."""

    def __init__(self) -> None:
        super().__init__()
        self.tables: list[list[dict]] = []
        self._in_table = False
        self._in_row = False
        self._in_cell = False
        self._cur_table: list[dict] = []
        self._cur_row_cells: list[str] = []
        self._cur_row_links: list[str] = []
        self._cur_cell: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if tag == "table":
            self._in_table = True
            self._cur_table = []
        elif tag == "tr" and self._in_table:
            self._in_row = True
            self._cur_row_cells = []
            self._cur_row_links = []
            if attr_map.get("onclick"):
                self._cur_row_links.append(attr_map["onclick"])
        elif tag in ("td", "th") and self._in_row:
            self._in_cell = True
            self._cur_cell = []
            if attr_map.get("onclick"):
                self._cur_row_links.append(attr_map["onclick"])
        elif self._in_row:
            for key in ("href", "onclick", "data-url", "data-code"):
                val = attr_map.get(key)
                if val:
                    self._cur_row_links.append(val)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in ("td", "th") and self._in_cell:
            text = re.sub(r"\s+", " ", "".join(self._cur_cell)).strip()
            self._cur_row_cells.append(text)
            self._in_cell = False
        elif tag == "tr" and self._in_row:
            if any(c for c in self._cur_row_cells):
                self._cur_table.append(
                    {"cells": self._cur_row_cells, "links": self._cur_row_links}
                )
            self._in_row = False
        elif tag == "table" and self._in_table:
            if self._cur_table:
                self.tables.append(self._cur_table)
            self._in_table = False

    def handle_data(self, data: str) -> None:
        if self._in_cell:
            self._cur_cell.append(data)


def norm_text(text: str) -> str:
    s = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"\s+", " ", s).strip().lower()


def parse_fecha_dmy(text: str) -> str | None:
    m = re.search(r"(\d{2})[-/](\d{2})[-/](\d{4})", text)
    if not m:
        return None
    dd, mm, yyyy = m.groups()
    return f"{yyyy}-{mm}-{dd}"


def parse_float(text: str) -> float | None:
    m = re.search(r"-?\d+(?:[.,]\d+)?", text)
    if not m:
        return None
    return float(m.group(0).replace(",", "."))


def parse_extremo(text: str) -> tuple[float | None, str | None]:
    # Formato DMH: "-1.61m --> 02-11-2024"
    parts = text.split("-->")
    val = parse_float(parts[0]) if parts else None
    fecha = parse_fecha_dmy(parts[1]) if len(parts) > 1 else None
    return val, fecha


def extract_dmh_code(links: list[str]) -> str | None:
    for item in links:
        m = re.search(r"vermas_convencional\.php\?[^\"'\s]*\bcode=(\d+)", item, re.IGNORECASE)
        if m:
            return m.group(1)
        m = re.search(r"[?&]code=(\d+)", item, re.IGNORECASE)
        if m:
            return m.group(1)
    return None


def fetch_html(url: str, timeout: int = 25, retries: int = 3) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "MonitorRioParaguayDMH/1.1 (+https://github.com/Martino1972/monitor-rio-paraguay)",
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
    )
    ctx = ssl.create_default_context()
    waits = (5, 15, 30)
    last_exc: Exception | None = None

    for attempt in range(1, retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                raw = resp.read()
                charset = resp.headers.get_content_charset() or "utf-8"
                return raw.decode(charset, errors="replace")
        except urllib.error.HTTPError as exc:
            last_exc = exc
            # No reintentar errores 4xx salvo 429 (rate limit)
            if 400 <= exc.code < 500 and exc.code != 429:
                raise
            print(f"Aviso: HTTP {exc.code} en {url} (intento {attempt}/{retries}).", file=sys.stderr)
        except (urllib.error.URLError, TimeoutError, ssl.SSLError, OSError) as exc:
            last_exc = exc
            print(f"Aviso: error de red/SSL en {url} (intento {attempt}/{retries}): {exc}", file=sys.stderr)

        if attempt < retries:
            delay = waits[min(attempt - 1, len(waits) - 1)]
            time.sleep(delay)

    assert last_exc is not None
    raise last_exc


def parse_rio_paraguay_table(html: str) -> dict[str, dict]:
    parser = TableParser()
    parser.feed(html)

    parsed: dict[str, dict] = {}
    for table in parser.tables:
        if not table:
            continue
        head_cells = table[0]["cells"]
        flat_head = " ".join(norm_text(c) for c in head_cells)
        if "localidad" not in flat_head or "nivel" not in flat_head:
            continue
        names = [norm_text(r["cells"][0]) for r in table[1:] if r["cells"]]
        if not any("asuncion" in n for n in names):
            continue

        for row_obj in table[1:]:
            row = row_obj["cells"]
            if len(row) < 6:
                continue
            loc = row[0].strip()
            fecha = parse_fecha_dmy(row[1])
            nivel = parse_float(row[2])
            var_cm = parse_float(row[3])
            min_v, min_f = parse_extremo(row[4])
            max_v, max_f = parse_extremo(row[5])
            if not fecha or nivel is None:
                continue
            dmh_code = extract_dmh_code(row_obj["links"])
            parsed[norm_text(loc)] = {
                "nombre_dmh": loc,
                "fecha": fecha,
                "nivel_m": round(nivel, 2),
                "variacion_cm": int(round(var_cm)) if var_cm is not None else 0,
                "min_hist_m": round(min_v, 2) if min_v is not None else None,
                "min_hist_fecha": min_f,
                "max_hist_m": round(max_v, 2) if max_v is not None else None,
                "max_hist_fecha": max_f,
                "dmh_code": dmh_code,
            }
        break
    return parsed


def parse_station_daily(html: str) -> list[tuple[str, float]]:
    parser = TableParser()
    parser.feed(html)
    out: list[tuple[str, float]] = []
    for table in parser.tables:
        if not table or len(table[0]["cells"]) < 2:
            continue
        headers = [norm_text(c) for c in table[0]["cells"]]
        idx_fecha = next((i for i, h in enumerate(headers) if "fecha" in h), None)
        idx_nivel = next((i for i, h in enumerate(headers) if "nivel" in h or "altura" in h), None)
        if idx_fecha is None or idx_nivel is None:
            continue

        for row_obj in table[1:]:
            row = row_obj["cells"]
            if len(row) <= max(idx_fecha, idx_nivel):
                continue
            fecha = parse_fecha_dmy(row[idx_fecha])
            nivel = parse_float(row[idx_nivel])
            if fecha and nivel is not None:
                out.append((fecha, round(nivel, 2)))
        if out:
            break
    return out


def merge_series(existing: list[list], updates: list[tuple[str, float, str]]) -> list[list]:
    by_date: dict[str, list] = {}
    for item in existing:
        if len(item) >= 2:
            by_date[item[0]] = [item[0], round(float(item[1]), 2), item[2] if len(item) > 2 else "dmh"]
    for fecha, nivel, origen in updates:
        prev = by_date.get(fecha)
        # No degradar un hito secular etiquetado si ya existe
        if prev and prev[2] == "hito" and origen == "dmh":
            by_date[fecha] = [fecha, round(float(nivel), 2), "hito"]
        else:
            by_date[fecha] = [fecha, round(float(nivel), 2), origen]
    return sorted(by_date.values(), key=lambda x: x[0])


def data_snapshot(db: dict) -> dict:
    """Instantánea solo de datos reales (excluye actualizado_iso) para detectar cambios efectivos."""
    return {
        "fecha_corte": db.get("metadata", {}).get("fecha_corte"),
        "estaciones": db.get("estaciones", []),
        "series_historicas": db.get("series_historicas", {}),
    }


def write_json_atomic(path: Path, payload: dict) -> None:
    json_out = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        f.write(json_out)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_path, path)


def main() -> int:
    if not JSON_PATH.exists():
        print(f"Error: no se encontró {JSON_PATH}", file=sys.stderr)
        return 1

    with JSON_PATH.open("r", encoding="utf-8") as f:
        db = json.load(f)

    before_snapshot = copy.deepcopy(data_snapshot(db))

    print("Consultando DMH (tabla convencional Río Paraguay)...")
    try:
        html_conv = fetch_html(URL_CONVENCIONALES)
    except Exception as exc:
        print(f"Error: no se pudo descargar la tabla de la DMH ({exc}).", file=sys.stderr)
        return 2

    dmh_rows = parse_rio_paraguay_table(html_conv)
    if not dmh_rows:
        print("Error: no se pudo extraer la tabla del Río Paraguay desde DMH.", file=sys.stderr)
        return 2

    actualizadas = 0
    matched_keys: set[str] = set()
    unmatched_stations: list[str] = []
    fechas_py: list[str] = []
    series = db.setdefault("series_historicas", {})

    for est in db.get("estaciones", []):
        key_dmh = norm_text(est.get("nombre_dmh") or est["nombre"])
        key_alt = norm_text(est["nombre"])
        row = dmh_rows.get(key_dmh) or dmh_rows.get(key_alt)
        if not row:
            unmatched_stations.append(est["nombre"])
            continue

        matched_key = key_dmh if key_dmh in dmh_rows else key_alt
        matched_keys.add(matched_key)

        est["fecha"] = row["fecha"]
        est["nivel_m"] = row["nivel_m"]
        est["variacion_cm"] = row["variacion_cm"]
        if row["min_hist_m"] is not None:
            est["min_hist_m"] = row["min_hist_m"]
        if row["min_hist_fecha"]:
            est["min_hist_fecha"] = row["min_hist_fecha"]
        if row["max_hist_m"] is not None:
            est["max_hist_m"] = row["max_hist_m"]
        if row["max_hist_fecha"]:
            est["max_hist_fecha"] = row["max_hist_fecha"]
        if row.get("dmh_code"):
            est["dmh_code"] = row["dmh_code"]

        est["record_hoy"] = bool(
            est.get("max_hist_fecha") == est["fecha"]
            and est.get("max_hist_m") is not None
            and est["nivel_m"] >= est["max_hist_m"] - 0.001
        )
        if est.get("pais") == "PY":
            fechas_py.append(est["fecha"])

        sid = est["id"]
        series[sid] = merge_series(series.get(sid, []), [(est["fecha"], est["nivel_m"], "dmh")])
        actualizadas += 1

    if unmatched_stations:
        print(f"Aviso: estaciones sin coincidencia en la tabla DMH: {', '.join(unmatched_stations)}")

    extra_dmh = [v["nombre_dmh"] for k, v in dmh_rows.items() if k not in matched_keys]
    if extra_dmh:
        print(f"Nota: localidades nuevas presentes en DMH no configuradas en JSON: {', '.join(extra_dmh)}")

    # Descargar detalle diario reciente para todas las estaciones con dmh_code
    stations_with_code = [e for e in db.get("estaciones", []) if e.get("dmh_code")]
    print(f"Consultando detalle diario DMH para {len(stations_with_code)} estación(es)...")
    detail_ok = 0
    total_detail_rows = 0

    for idx, est in enumerate(stations_with_code):
        code = str(est["dmh_code"])
        sid = est["id"]
        url_det = f"{URL_DETALLE_BASE}{code}"
        try:
            if idx > 0:
                time.sleep(0.35)
            html_det = fetch_html(url_det, timeout=20, retries=2)
            det_rows = parse_station_daily(html_det)
            if det_rows:
                series[sid] = merge_series(
                    series.get(sid, []),
                    [(d, v, "dmh") for d, v in det_rows],
                )
                detail_ok += 1
                total_detail_rows += len(det_rows)
            else:
                print(f"  Aviso: sin tabla diaria reconocible para {est['nombre']} (code={code}).")
        except Exception as exc:
            print(f"  Aviso: no se pudo descargar el detalle de {est['nombre']} (code={code}): {exc}")

    print(f"  -> Detalle diario procesado en {detail_ok}/{len(stations_with_code)} estaciones ({total_detail_rows} registros fusionados).")

    if fechas_py:
        db["metadata"]["fecha_corte"] = max(fechas_py)

    after_snapshot = data_snapshot(db)
    if after_snapshot == before_snapshot:
        print(
            f"Sin cambios en los datos reales ({actualizadas} estaciones verificadas, "
            f"corte {db['metadata']['fecha_corte']}). No se modifica el archivo."
        )
        return 0

    tz_py = timezone(timedelta(hours=-3))
    ahora = datetime.now(tz_py)
    db["metadata"]["actualizado_iso"] = ahora.isoformat(timespec="seconds")

    write_json_atomic(JSON_PATH, db)

    asu = next((e for e in db["estaciones"] if e["id"] == "asuncion"), None)
    recs = sum(1 for e in db["estaciones"] if e.get("record_hoy"))
    print(f"OK: {actualizadas} estaciones actualizadas (corte {db['metadata']['fecha_corte']}).")
    if asu:
        print(f"Asunción: {asu['nivel_m']:.2f} m ({asu['variacion_cm']:+d} cm) | Récords hoy: {recs}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
