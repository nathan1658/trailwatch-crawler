#!/usr/bin/env python3
"""Local catalog builder and zero-dependency HTTP server for the TrailWatch map dashboard."""

from __future__ import annotations

import argparse
import gzip
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import urllib.parse
import webbrowser

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"

RECORD_ID_RE = re.compile(r"^\d+$")
GPX_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.gpx$")
SYNC_LOCK = threading.Lock()


def is_hk_point(lat: float | None, lon: float | None) -> bool:
    if lat is None or lon is None:
        return False
    return 22.1 <= lat <= 22.6 and 113.8 <= lon <= 114.5


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def summarize_record(record: dict) -> dict:
    tracks = [
        pt
        for pt in (record.get("tracks") or [])
        if isinstance(pt, dict)
        and pt.get("latitude") is not None
        and pt.get("longitude") is not None
    ]
    bbox: list[float] | None = None
    start_point: list[float] | None = None
    end_point: list[float] | None = None

    if tracks:
        lats = [float(pt["latitude"]) for pt in tracks]
        lons = [float(pt["longitude"]) for pt in tracks]
        bbox = [min(lats), min(lons), max(lats), max(lons)]
        start_point = [lats[0], lons[0]]
        end_point = [lats[-1], lons[-1]]
    else:
        sp = record.get("trackStartPoint") or {}
        if sp.get("latitude") is not None and sp.get("longitude") is not None:
            lat, lon = float(sp["latitude"]), float(sp["longitude"])
            start_point = [lat, lon]
            end_point = [lat, lon]
            bbox = [lat, lon, lat, lon]

    raw_date = str(record.get("startAt") or record.get("createdAt") or "")
    date_part = raw_date[:10] if len(raw_date) >= 10 else "unknown-date"
    year = raw_date[:4] if len(raw_date) >= 4 else ""
    month = raw_date[5:7] if len(raw_date) >= 7 else ""
    rid = record["id"]

    return {
        "id": rid,
        "title": record.get("title") or f"Record {rid}",
        "description": record.get("description") or "",
        "type": record.get("type") or "hiking",
        "startAt": record.get("startAt") or "",
        "endAt": record.get("endAt") or "",
        "year": year,
        "month": month,
        "distance": record.get("distance") or 0,
        "duration": record.get("duration") or 0,
        "ascent": record.get("ascent") or 0,
        "descent": record.get("descent") or 0,
        "startElevation": record.get("startElevation"),
        "endElevation": record.get("endElevation"),
        "highestElevation": record.get("highestElevation"),
        "lowestElevation": record.get("lowestElevation"),
        "averageSpeed": record.get("averageSpeed") or 0,
        "difficulty": record.get("difficulty"),
        "startDistrict": record.get("startDistrict") or "",
        "endDistrict": record.get("endDistrict") or "",
        "viaDistrict": record.get("viaDistrict") or "",
        "visibility": record.get("visibility") or "",
        "trackPolyline": record.get("trackPolyline") or "",
        "trackPoints": len(record.get("tracks") or []),
        "bbox": bbox,
        "startPoint": start_point,
        "endPoint": end_point,
        "isHongKong": bool(
            start_point and is_hk_point(start_point[0], start_point[1])
        ),
        "gpxFile": f"{date_part}_{rid}.gpx",
        "coverImageUrl": (record.get("coverImage") or {}).get("url") or "",
        "trackImageUrl": (record.get("trackImage") or {}).get("url") or "",
    }


def build_catalog(output_dir: Path) -> Path:
    records_dir = output_dir / "records"
    catalog_path = output_dir / "catalog.json"
    entries: list[dict] = []

    if records_dir.exists():
        for rec_file in sorted(records_dir.glob("*.json")):
            try:
                raw = json.loads(rec_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(raw, dict) and raw.get("id") is not None:
                entries.append(summarize_record(raw))

    entries.sort(key=lambda r: str(r.get("startAt") or ""), reverse=True)
    payload = json.dumps(entries, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )
    atomic_write_bytes(catalog_path, payload)
    return catalog_path


def sanitize_record_for_public(record: dict) -> dict:
    clean = dict(record)
    owner = record.get("owner")
    if isinstance(owner, dict):
        clean["owner"] = {"name": owner.get("name") or ""}
    else:
        clean.pop("owner", None)

    clean_tracks: list[list] = []
    for pt in record.get("tracks") or []:
        if (
            not isinstance(pt, dict)
            or pt.get("latitude") is None
            or pt.get("longitude") is None
        ):
            continue
        ele = pt.get("elevation")
        clean_tracks.append(
            [
                round(float(pt["latitude"]), 6),
                round(float(pt["longitude"]), 6),
                round(float(ele), 1) if ele is not None else None,
                pt.get("timestamp"),
                round(float(pt.get("distance") or 0), 4),
                round(float(pt.get("speed") or 0), 2),
            ]
        )
    clean["tracks"] = clean_tracks
    clean["trackFormat"] = "tuple6"
    return clean


def export_public_data(output_dir: Path, public_dir: Path) -> int:
    catalog_path = build_catalog(output_dir)
    atomic_write_bytes(public_dir / "catalog.json", catalog_path.read_bytes())

    summary_csv = output_dir / "summary.csv"
    if summary_csv.exists():
        atomic_write_bytes(public_dir / "summary.csv", summary_csv.read_bytes())

    pub_records_dir = public_dir / "records"
    pub_records_dir.mkdir(parents=True, exist_ok=True)
    written_names: set[str] = set()

    records_dir = output_dir / "records"
    if records_dir.exists():
        for rec_file in sorted(records_dir.glob("*.json")):
            try:
                raw = json.loads(rec_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(raw, dict) or raw.get("id") is None:
                continue
            sanitized = sanitize_record_for_public(raw)
            payload = json.dumps(
                sanitized, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
            atomic_write_bytes(pub_records_dir / rec_file.name, payload)
            written_names.add(rec_file.name)

    for stale in pub_records_dir.glob("*.json"):
        if stale.name not in written_names:
            stale.unlink()

    return len(written_names)


def ensure_fresh_catalog(output_dir: Path) -> Path:
    catalog_path = output_dir / "catalog.json"
    index_path = output_dir / "index.json"
    records_dir = output_dir / "records"

    if not catalog_path.exists():
        return build_catalog(output_dir)

    cat_mtime = catalog_path.stat().st_mtime
    if index_path.exists() and index_path.stat().st_mtime > cat_mtime:
        return build_catalog(output_dir)
    if records_dir.exists() and records_dir.stat().st_mtime > cat_mtime:
        return build_catalog(output_dir)
    return catalog_path


def resolve_safe_child(root: Path, rel_path: str) -> Path | None:
    try:
        candidate = (root / rel_path).resolve()
        root_resolved = root.resolve()
    except OSError:
        return None
    if candidate == root_resolved or root_resolved not in candidate.parents:
        return None
    return candidate


class DashboardHandler(BaseHTTPRequestHandler):
    """Serves static frontend assets, catalog/record JSON, GPX files, and sync trigger."""

    output_dir: Path = BASE_DIR / "output"
    web_dir: Path = WEB_DIR

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def send_bytes(
        self,
        body: bytes,
        content_type: str,
        status: int = HTTPStatus.OK,
        cache_control: str = "no-cache",
        attachment_name: str | None = None,
        allow_gzip: bool = False,
    ) -> None:
        use_gzip = (
            allow_gzip
            and len(body) > 1024
            and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        )
        payload = gzip.compress(body, compresslevel=5) if use_gzip else body

        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", cache_control)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        if attachment_name:
            self.send_header(
                "Content-Disposition", f'attachment; filename="{attachment_name}"'
            )
        self.end_headers()
        self.wfile.write(payload)

    def send_json(self, obj: object, status: int = HTTPStatus.OK) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_bytes(
            raw,
            "application/json; charset=utf-8",
            status=status,
            cache_control="no-store",
            allow_gzip=True,
        )

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)

        if path == "/api/capabilities":
            self.send_json({"sync": True})
            return

        if path in ("/api/catalog.json", "/data/catalog.json"):
            if (self.output_dir / "records").exists():
                catalog_path = ensure_fresh_catalog(self.output_dir)
            else:
                catalog_path = BASE_DIR / "data" / "catalog.json"
            if not catalog_path.is_file():
                self.send_json({"error": "Catalog not found"}, HTTPStatus.NOT_FOUND)
                return
            self.send_bytes(
                catalog_path.read_bytes(),
                "application/json; charset=utf-8",
                cache_control="no-cache",
                allow_gzip=True,
            )
            return

        rec_prefix = (
            "/api/records/"
            if path.startswith("/api/records/")
            else "/data/records/"
            if path.startswith("/data/records/")
            else None
        )
        if rec_prefix and path.endswith(".json"):
            rec_id = path[len(rec_prefix) : -len(".json")]
            if not RECORD_ID_RE.fullmatch(rec_id):
                self.send_json({"error": "Invalid record id"}, HTTPStatus.BAD_REQUEST)
                return
            target = resolve_safe_child(self.output_dir / "records", f"{rec_id}.json")
            if not target or not target.is_file():
                target = resolve_safe_child(BASE_DIR / "data" / "records", f"{rec_id}.json")
            if not target or not target.is_file():
                self.send_json({"error": "Record not found"}, HTTPStatus.NOT_FOUND)
                return
            self.send_bytes(
                target.read_bytes(),
                "application/json; charset=utf-8",
                cache_control="max-age=3600",
                allow_gzip=True,
            )
            return

        gpx_prefix = (
            "/api/gpx/"
            if path.startswith("/api/gpx/")
            else "/data/gpx/"
            if path.startswith("/data/gpx/")
            else None
        )
        if gpx_prefix:
            filename = path[len(gpx_prefix) :]
            if not GPX_NAME_RE.fullmatch(filename):
                self.send_json({"error": "Invalid GPX filename"}, HTTPStatus.BAD_REQUEST)
                return
            target = resolve_safe_child(self.output_dir / "gpx", filename)
            if not target or not target.is_file():
                self.send_json({"error": "GPX file not found"}, HTTPStatus.NOT_FOUND)
                return
            self.send_bytes(
                target.read_bytes(),
                "application/gpx+xml; charset=utf-8",
                cache_control="max-age=3600",
                attachment_name=filename,
                allow_gzip=True,
            )
            return

        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        static_target = resolve_safe_child(self.web_dir, rel)
        if not static_target or not static_target.is_file():
            self.send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return

        mime, _ = mimetypes.guess_type(str(static_target))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in (
            "application/javascript",
            "text/javascript",
        ):
            content_type = f"{content_type}; charset=utf-8"

        cache = "max-age=86400" if rel.startswith("vendor/") else "no-cache"
        self.send_bytes(
            static_target.read_bytes(),
            content_type,
            cache_control=cache,
            allow_gzip=True,
        )

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/api/sync":
            self.send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return

        if not SYNC_LOCK.acquire(blocking=False):
            self.send_json(
                {"ok": False, "error": "Sync already in progress"},
                HTTPStatus.CONFLICT,
            )
            return

        try:
            proc = subprocess.run(
                [
                    sys.executable,
                    str(BASE_DIR / "crawl.py"),
                    "--output",
                    str(self.output_dir),
                ],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=300,
            )
            catalog_path = build_catalog(self.output_dir)
            if (BASE_DIR / "data").exists():
                export_public_data(self.output_dir, BASE_DIR / "data")
            total = len(json.loads(catalog_path.read_text(encoding="utf-8")))
            if proc.returncode != 0:
                self.send_json(
                    {
                        "ok": False,
                        "total": total,
                        "error": (proc.stderr or proc.stdout).strip()[-600:],
                    },
                    HTTPStatus.BAD_GATEWAY,
                )
                return
            self.send_json(
                {"ok": True, "total": total, "output": proc.stdout.strip()[-800:]}
            )
        except Exception as err:
            self.send_json({"ok": False, "error": str(err)}, HTTPStatus.INTERNAL_SERVER_ERROR)
        finally:
            SYNC_LOCK.release()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Serve the local TrailWatch interactive map & analytics dashboard."
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host")
    parser.add_argument("--port", type=int, default=8765, help="Bind port")
    parser.add_argument("--output", default="output", help="Data directory")
    parser.add_argument(
        "--build-only", action="store_true", help="Build catalog.json and exit"
    )
    parser.add_argument(
        "--export-public",
        nargs="?",
        const="data",
        default=None,
        metavar="DIR",
        help="Export sanitized public catalog and track JSONs (default: data/) and exit",
    )
    parser.add_argument(
        "--open", action="store_true", help="Open dashboard in default browser"
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    output_dir = Path(args.output)
    if not output_dir.is_absolute():
        output_dir = BASE_DIR / output_dir

    if args.export_public is not None:
        public_dir = Path(args.export_public)
        if not public_dir.is_absolute():
            public_dir = BASE_DIR / public_dir
        exported = export_public_data(output_dir, public_dir)
        total_bytes = sum(
            p.stat().st_size for p in public_dir.rglob("*") if p.is_file()
        )
        print(
            f"Exported {exported} sanitized records to {public_dir} "
            f"({total_bytes / 1024 / 1024:.2f} MB)",
            flush=True,
        )
        return 0

    catalog_path = build_catalog(output_dir)
    count = len(json.loads(catalog_path.read_text(encoding="utf-8")))
    print(f"Built {catalog_path} ({count} records, {catalog_path.stat().st_size:,} bytes)", flush=True)

    if args.build_only:
        return 0

    DashboardHandler.output_dir = output_dir
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((args.host, args.port), DashboardHandler)
    url = f"http://{args.host}:{args.port}"
    print(f"TrailWatch Field Atlas running at {url}", flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
