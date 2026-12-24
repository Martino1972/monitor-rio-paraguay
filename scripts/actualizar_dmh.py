#!/usr/bin/env python3
"""
Actualizador automático de la base de datos del Monitor Hidrológico — Río Paraguay (DMH).
Usa únicamente la biblioteca estándar de Python 3 (no requiere pip install).

Uso:
    python3 scripts/actualizar_dmh.py

Qué hace:
1. Descarga la tabla de estaciones convencionales del Río Paraguay desde la DMH.
2. Descarga los últimos registros diarios de Asunción (código 2000086218).
3. Actualiza data/datos_rio_paraguay.json conservando todo el historial previo (fusiona por fecha).
"""

from __future__ import annotations

import json
import re
import ssl
import sys
import unicodedata
import urllib.request
from datetime import datetime, timezone, timedelta
from html.parser import HTMLParser
from pathlib import Path

URL_CONVENCIONALES = "https://www.meteorologia.gov.py/nivel-rio/indexconvencional.php"
URL_ASUNCION = "https://www.meteorologia.gov.py/nivel-rio/vermas_convencional.php?code=2000086218"

BASE_DIR = Path(__file__).resolve().parent.parent
JSON_PATH = BASE_DIR / "data" / "datos_rio_paraguay.json"


class TableParser(HTMLParser):
    """Extractor minimalista de tablas HTML sin dependencias externas."""

    def __init__(self) -> None:
        super().__init__()
        self.tables: list[list[list[str]]] = []
        self._in_table = False
        self._in_row = False
        self._in_cell = False
        self._cur_table: list[list[str]] = []
        self._cur_row: list[str] = []
        self._cur_cell: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag == "table":
            self._in_table = True
            self._cur_table = []
        elif tag == "tr" and self._in_table:
            self._in_row = True
            self._cur_row = []
        elif tag in ("td", "th") and self._in_row:
            self._in_cell = True
            self._cur_cell = []

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in ("td", "th") and self._in_cell:
            text = re.sub(r"\s+", " ", "".join(self._cur_cell)).strip()
            self._cur_row.append(text)
            self._in_cell = False
        elif tag == "tr" and self._in_row:
            if any(c for c in self._cur_row):
                self._cur_table.append(self._cur_row)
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
    m = re.search(r"(\d{2})-(\d{2})-(\d{4})", text)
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


def fetch_html(url: str, timeout: int = 25) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "MonitorRioParaguayDMH/1.0 (+https://www.meteorologia.gov.py)",
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
    )
    ctx = ssl.create_default_context()
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        raw = resp.read()
        charset = resp.headers.get_content_charset() or "utf-8"
        return raw.decode(charset, errors="replace")


def parse_rio_paraguay_table(html: str) -> dict[str, dict]:
    parser = TableParser()
    parser.feed(html)

    parsed: dict[str, dict] = {}
    for table in parser.tables:
        flat_head = " ".join(norm_text(c) for c in table[0]) if table else ""
        if "localidad" not in flat_head or "nivel" not in flat_head:
            continue
        # Confirmar que contiene estaciones del Río Paraguay (ej. Asunción)
        names = [norm_text(r[0]) for r in table[1:] if r]
        if not any("asuncion" in n for n in names):
            continue
        for row in table[1:]:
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
            parsed[norm_text(loc)] = {
                "nombre_dmh": loc,
                "fecha": fecha,
                "nivel_m": round(nivel, 2),
                "variacion_cm": int(round(var_cm)) if var_cm is not None else 0,
                "min_hist_m": round(min_v, 2) if min_v is not None else None,
                "min_hist_fecha": min_f,
                "max_hist_m": round(max_v, 2) if max_v is not None else None,
                "max_hist_fecha": max_f,
            }
        break
    return parsed


def parse_asuncion_daily(html: str) -> list[tuple[str, float]]:
    parser = TableParser()
    parser.feed(html)
    out: list[tuple[str, float]] = []
    for table in parser.tables:
        if not table or len(table[0]) < 2:
            continue
        h0 = norm_text(table[0][0])
        h1 = norm_text(table[0][1])
        if "fecha" in h0 and "nivel" in h1:
            for row in table[1:]:
                if len(row) < 2:
                    continue
                fecha = parse_fecha_dmy(row[0])
                nivel = parse_float(row[1])
                if fecha and nivel is not None:
                    out.append((fecha, round(nivel, 2)))
            break
    return out


def merge_series(existing: list[list], updates: list[tuple[str, float, str]]) -> list[list]:
    by_date: dict[str, list] = {}
    for item in existing:
        if len(item) >= 2:
            by_date[item[0]] = [item[0], round(float(item[1]), 2), item[2] if len(item) > 2 else "dmh"]
    for fecha, nivel, origen in updates:
        prev = by_date.get(fecha)
        # No degradar un hito secular etiquetado si ya existe con el mismo valor
        if prev and prev[2] == "hito" and origen == "dmh":
            by_date[fecha] = [fecha, round(float(nivel), 2), "hito"]
        else:
            by_date[fecha] = [fecha, round(float(nivel), 2), origen]
    return sorted(by_date.values(), key=lambda x: x[0])


def main() -> int:
    if not JSON_PATH.exists():
        print(f"Error: no se encontró {JSON_PATH}", file=sys.stderr)
        return 1

    with JSON_PATH.open("r", encoding="utf-8") as f:
        db = json.load(f)

    print("Consultando DMH (tabla convencional Río Paraguay)...")
    html_conv = fetch_html(URL_CONVENCIONALES)
    dmh_rows = parse_rio_paraguay_table(html_conv)
    if not dmh_rows:
        print("Error: no se pudo extraer la tabla del Río Paraguay desde DMH.", file=sys.stderr)
        return 2

    actualizadas = 0
    fechas_py: list[str] = []
    series = db.setdefault("series_historicas", {})

    for est in db.get("estaciones", []):
        key_dmh = norm_text(est.get("nombre_dmh") or est["nombre"])
        row = dmh_rows.get(key_dmh) or dmh_rows.get(norm_text(est["nombre"]))
        if not row:
            continue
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

    print("Consultando DMH (serie diaria de Asunción)...")
    try:
        html_asu = fetch_html(URL_ASUNCION)
        asu_rows = parse_asuncion_daily(html_asu)
        if asu_rows:
            series["asuncion"] = merge_series(
                series.get("asuncion", []),
                [(d, v, "dmh") for d, v in asu_rows],
            )
            print(f"  -> {len(asu_rows)} registros recientes fusionados para Asunción.")
    except Exception as exc:
        print(f"Aviso: no se pudo descargar el detalle de Asunción ({exc}); se conservó la lectura principal.")

    tz_py = timezone(timedelta(hours=-3))
    ahora = datetime.now(tz_py)
    if fechas_py:
        db["metadata"]["fecha_corte"] = max(fechas_py)
    db["metadata"]["actualizado_iso"] = ahora.isoformat(timespec="seconds")

    json_out = json.dumps(db, ensure_ascii=False, indent=2)
    JSON_PATH.write_text(json_out + "\n", encoding="utf-8")

    asu = next((e for e in db["estaciones"] if e["id"] == "asuncion"), None)
    recs = sum(1 for e in db["estaciones"] if e.get("record_hoy"))
    print(f"OK: {actualizadas} estaciones actualizadas (corte {db['metadata']['fecha_corte']}).")
    if asu:
        print(f"Asunción: {asu['nivel_m']:.2f} m ({asu['variacion_cm']:+d} cm) | Récords hoy: {recs}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
