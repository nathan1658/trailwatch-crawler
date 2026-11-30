#!/usr/bin/env python3
"""Zero-dependency TrailWatch activity records crawler."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime, timezone
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

BASE_URL = "https://www.trailwatch.hk/api/web"
BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
GPX_NS = "http://www.topografix.com/GPX/1/1"
TOKEN_KEYS = (
    "TRAILWATCH_ACCESS_TOKEN",
    "TRAILWATCH_REFRESH_TOKEN",
    "TRAILWATCH_CSRF_TOKEN",
)
CSV_COLUMNS = [
    "id",
    "start_at",
    "end_at",
    "title",
    "type",
    "distance_km",
    "duration_s",
    "ascent_m",
    "descent_m",
    "start_elevation_m",
    "end_elevation_m",
    "highest_elevation_m",
    "lowest_elevation_m",
    "average_speed_kmh",
    "difficulty",
    "start_district",
    "end_district",
    "via_district",
    "visibility",
    "track_points",
    "photo_count",
    "cover_image_url",
    "track_image_url",
]


def parse_cookie_string(cookie_str: str) -> dict[str, str]:
    cookies: dict[str, str] = {}
    for part in cookie_str.split(";"):
        if "=" not in part:
            continue
        key, val = part.strip().split("=", 1)
        if key:
            cookies[key.strip()] = val.strip()
    return cookies


def strip_bearer(token: str) -> str:
    cleaned = token.strip()
    if cleaned.lower().startswith("bearer "):
        return cleaned[7:].strip()
    return cleaned


def load_config(env_path: Path) -> dict[str, str]:
    cfg: dict[str, str] = {}
    if env_path.exists():
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            cfg[key.strip()] = val

    for key in (*TOKEN_KEYS, "TRAILWATCH_COOKIE"):
        if key in os.environ and os.environ[key]:
            cfg[key] = os.environ[key]

    if cfg.get("TRAILWATCH_COOKIE"):
        parsed = parse_cookie_string(cfg["TRAILWATCH_COOKIE"])
        cfg.setdefault("TRAILWATCH_REFRESH_TOKEN", parsed.get("user_refresh_token", ""))
        cfg.setdefault("TRAILWATCH_CSRF_TOKEN", parsed.get("user_csrf_token", ""))
        if not cfg.get("TRAILWATCH_REFRESH_TOKEN") and parsed.get("user_refresh_token"):
            cfg["TRAILWATCH_REFRESH_TOKEN"] = parsed["user_refresh_token"]
        if not cfg.get("TRAILWATCH_CSRF_TOKEN") and parsed.get("user_csrf_token"):
            cfg["TRAILWATCH_CSRF_TOKEN"] = parsed["user_csrf_token"]

    cfg["TRAILWATCH_ACCESS_TOKEN"] = strip_bearer(cfg.get("TRAILWATCH_ACCESS_TOKEN", ""))
    cfg["TRAILWATCH_REFRESH_TOKEN"] = cfg.get("TRAILWATCH_REFRESH_TOKEN", "").strip()
    cfg["TRAILWATCH_CSRF_TOKEN"] = cfg.get("TRAILWATCH_CSRF_TOKEN", "").strip()
    return cfg


def atomic_write_bytes(path: Path, data: bytes, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        if mode is not None:
            os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def atomic_write_text(path: Path, text: str, mode: int | None = None) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


def save_env(env_path: Path, updates: dict[str, str]) -> None:
    existing_lines: list[str] = []
    if env_path.exists():
        existing_lines = env_path.read_text(encoding="utf-8").splitlines()

    seen: set[str] = set()
    new_lines: list[str] = []
    for line in existing_lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in updates:
                new_lines.append(f"{key}={updates[key]}")
                seen.add(key)
                continue
        new_lines.append(line)

    for key, val in updates.items():
        if key not in seen:
            new_lines.append(f"{key}={val}")

    atomic_write_text(env_path, "\n".join(new_lines) + "\n", mode=0o600)


def retry_delay(headers, attempt: int) -> float:
    retry_after = headers.get("Retry-After") if headers else None
    if retry_after:
        try:
            return max(0.5, min(float(retry_after), 30.0))
        except ValueError:
            pass
    return float(2**attempt)


class TrailWatchClient:
    """Thread-safe TrailWatch Web API client with serialized JWT refresh."""

    def __init__(
        self,
        access_token: str,
        refresh_token: str,
        csrf_token: str,
        env_path: Path | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.access_token = access_token
        self.refresh_token = refresh_token
        self.csrf_token = csrf_token
        self.env_path = env_path
        self.timeout = timeout
        self._refresh_lock = threading.Lock()
        self.refreshed_count = 0

    def refresh_tokens(self, failed_token: str) -> None:
        with self._refresh_lock:
            if self.access_token and self.access_token != failed_token:
                return
            if not self.refresh_token or not self.csrf_token:
                raise RuntimeError(
                    "Access token is missing or expired and refresh/csrf tokens "
                    "are not configured. Update .env from browser DevTools."
                )

            req = urllib.request.Request(
                f"{BASE_URL}/auth/token/refresh",
                data=b"",
                method="POST",
                headers={
                    "User-Agent": BROWSER_UA,
                    "Accept": "application/json",
                    "Cookie": (
                        f"user_refresh_token={self.refresh_token}; "
                        f"user_csrf_token={self.csrf_token}"
                    ),
                    "X-Csrf-Token": urllib.parse.unquote(self.csrf_token),
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                    set_cookies = resp.headers.get_all("Set-Cookie") or []
            except urllib.error.HTTPError as err:
                body = err.read().decode("utf-8", "ignore")[:300]
                raise RuntimeError(
                    f"Token refresh failed (HTTP {err.code}): {body}. "
                    "Please re-login in your browser and update .env."
                ) from err

            result = payload.get("result") or {}
            new_access = strip_bearer(result.get("accessToken") or "")
            if not new_access:
                raise RuntimeError("Token refresh response did not include accessToken.")

            new_refresh = result.get("refreshToken") or self.refresh_token
            new_csrf = self.csrf_token
            for header_val in set_cookies:
                jar = SimpleCookie()
                jar.load(header_val)
                if "user_refresh_token" in jar:
                    new_refresh = jar["user_refresh_token"].value
                if "user_csrf_token" in jar:
                    new_csrf = jar["user_csrf_token"].value

            self.access_token = new_access
            self.refresh_token = new_refresh
            self.csrf_token = new_csrf
            self.refreshed_count += 1

            if self.env_path:
                save_env(
                    self.env_path,
                    {
                        "TRAILWATCH_ACCESS_TOKEN": self.access_token,
                        "TRAILWATCH_REFRESH_TOKEN": self.refresh_token,
                        "TRAILWATCH_CSRF_TOKEN": self.csrf_token,
                    },
                )

    def request_json(
        self, method: str, path: str, params: dict | None = None
    ) -> dict:
        if not self.access_token:
            self.refresh_tokens("")

        url = f"{BASE_URL}{path}"
        if params:
            url = f"{url}?{urllib.parse.urlencode(params)}"

        refreshed_for_401 = False
        attempt = 0
        max_retries = 3

        while True:
            token_used = self.access_token
            req = urllib.request.Request(
                url,
                method=method,
                headers={
                    "User-Agent": BROWSER_UA,
                    "Accept": "application/json",
                    "Authorization": f"Bearer {token_used}",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                if err.code == 401 and not refreshed_for_401:
                    refreshed_for_401 = True
                    self.refresh_tokens(token_used)
                    continue
                if (err.code == 429 or 500 <= err.code < 600) and attempt < max_retries:
                    time.sleep(retry_delay(err.headers, attempt))
                    attempt += 1
                    continue
                body = err.read().decode("utf-8", "ignore")[:300]
                raise RuntimeError(f"HTTP {err.code} on {method} {path}: {body}") from err
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                if attempt < max_retries:
                    time.sleep(float(2**attempt))
                    attempt += 1
                    continue
                raise RuntimeError(f"Network error on {method} {path}: {err}") from err

    def download_bytes(self, url: str) -> bytes:
        attempt = 0
        max_retries = 3
        while True:
            req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as err:
                if (err.code == 429 or 500 <= err.code < 600) and attempt < max_retries:
                    time.sleep(retry_delay(err.headers, attempt))
                    attempt += 1
                    continue
                raise RuntimeError(f"HTTP {err.code} downloading {url}") from err
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                if attempt < max_retries:
                    time.sleep(float(2**attempt))
                    attempt += 1
                    continue
                raise RuntimeError(f"Network error downloading {url}: {err}") from err

    def list_records(self, limit: int = 100) -> list[dict]:
        page = 1
        items: list[dict] = []
        seen_ids: set[int] = set()
        total: int | None = None

        while True:
            payload = self.request_json(
                "GET",
                "/records/route-activities",
                {"page": page, "limit": limit},
            )
            result = payload.get("result")
            if not isinstance(result, dict):
                raise RuntimeError(f"Unexpected list response on page {page}")

            batch = result.get("items") or []
            if total is None:
                total = result.get("total")

            for item in batch:
                rid = item.get("id")
                if rid is not None and rid not in seen_ids:
                    seen_ids.add(rid)
                    items.append(item)

            if not batch or len(batch) < limit:
                break
            if total is not None and len(items) >= int(total):
                break
            page += 1

        return items

    def get_record(self, record_id: int) -> dict:
        payload = self.request_json("GET", f"/records/route-activities/{record_id}")
        result = payload.get("result")
        if not isinstance(result, dict) or result.get("id") is None:
            raise RuntimeError(f"Unexpected detail response for record {record_id}")
        return result


def write_json(path: Path, data: object) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def load_valid_json(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if isinstance(data, dict) and data.get("id") is not None:
        return data
    return None


def format_gpx_time(ts_ms: object) -> str | None:
    if not isinstance(ts_ms, (int, float)):
        return None
    ms_int = int(round(ts_ms))
    dt = datetime.fromtimestamp(ms_int / 1000.0, tz=timezone.utc)
    rem_ms = ms_int % 1000
    if rem_ms:
        return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{rem_ms:03d}Z"
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def build_gpx(record: dict) -> str | None:
    points = [
        pt
        for pt in (record.get("tracks") or [])
        if isinstance(pt, dict)
        and pt.get("latitude") is not None
        and pt.get("longitude") is not None
    ]
    if not points:
        return None

    root = ET.Element(
        "gpx",
        {
            "version": "1.1",
            "creator": "trailwatch-crawler",
            "xmlns": GPX_NS,
        },
    )
    title = str(record.get("title") or f"TrailWatch Record {record.get('id')}")
    start_time = record.get("startAt") or record.get("createdAt")

    metadata = ET.SubElement(root, "metadata")
    ET.SubElement(metadata, "name").text = title
    if start_time:
        ET.SubElement(metadata, "time").text = str(start_time)

    trk = ET.SubElement(root, "trk")
    ET.SubElement(trk, "name").text = title
    if record.get("type"):
        ET.SubElement(trk, "type").text = str(record["type"])
    trkseg = ET.SubElement(trk, "trkseg")

    for pt in points:
        trkpt = ET.SubElement(
            trkseg,
            "trkpt",
            {"lat": str(pt["latitude"]), "lon": str(pt["longitude"])},
        )
        if pt.get("elevation") is not None:
            ET.SubElement(trkpt, "ele").text = str(pt["elevation"])
        iso_time = format_gpx_time(pt.get("timestamp"))
        if iso_time:
            ET.SubElement(trkpt, "time").text = iso_time

    ET.indent(root, space="  ")
    return ET.tostring(root, encoding="unicode", xml_declaration=True) + "\n"


def gpx_filename(record: dict) -> str:
    raw_date = str(record.get("startAt") or record.get("createdAt") or "")
    date_part = raw_date[:10] if len(raw_date) >= 10 else "unknown-date"
    return f"{date_part}_{record['id']}.gpx"


def photo_key_and_url(photo: object) -> tuple[str, str | None] | None:
    if isinstance(photo, str) and photo:
        return (photo, photo)
    if not isinstance(photo, dict):
        return None
    url = photo.get("url") or (photo.get("image") or {}).get("url")
    key = str(photo.get("id") or url or json.dumps(photo, sort_keys=True))
    return (key, url)


def collect_record_photos(record: dict) -> list[tuple[str, str | None]]:
    seen: set[str] = set()
    photos: list[tuple[str, str | None]] = []

    raw_list: list[object] = list(record.get("photos") or [])
    for pt in record.get("tracks") or []:
        if isinstance(pt, dict) and pt.get("photos"):
            raw_list.extend(pt["photos"])

    for entry in raw_list:
        parsed = photo_key_and_url(entry)
        if parsed and parsed[0] not in seen:
            seen.add(parsed[0])
            photos.append(parsed)
    return photos


def write_summary_csv(path: Path, records: list[dict]) -> None:
    ordered = sorted(
        records,
        key=lambda r: str(r.get("startAt") or r.get("createdAt") or ""),
        reverse=True,
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=CSV_COLUMNS)
            writer.writeheader()
            for r in ordered:
                cover_url = (r.get("coverImage") or {}).get("url") or ""
                track_url = (r.get("trackImage") or {}).get("url") or ""
                writer.writerow(
                    {
                        "id": r.get("id", ""),
                        "start_at": r.get("startAt", ""),
                        "end_at": r.get("endAt", ""),
                        "title": r.get("title", ""),
                        "type": r.get("type", ""),
                        "distance_km": r.get("distance", ""),
                        "duration_s": r.get("duration", ""),
                        "ascent_m": r.get("ascent", ""),
                        "descent_m": r.get("descent", ""),
                        "start_elevation_m": r.get("startElevation", ""),
                        "end_elevation_m": r.get("endElevation", ""),
                        "highest_elevation_m": r.get("highestElevation", ""),
                        "lowest_elevation_m": r.get("lowestElevation", ""),
                        "average_speed_kmh": r.get("averageSpeed", ""),
                        "difficulty": r.get("difficulty", ""),
                        "start_district": r.get("startDistrict", ""),
                        "end_district": r.get("endDistrict", ""),
                        "via_district": r.get("viaDistrict", ""),
                        "visibility": r.get("visibility", ""),
                        "track_points": len(r.get("tracks") or []),
                        "photo_count": len(collect_record_photos(r)),
                        "cover_image_url": cover_url,
                        "track_image_url": track_url,
                    }
                )
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def download_record_media(
    client: TrailWatchClient, record: dict, media_root: Path
) -> int:
    urls: list[str] = []
    for field in ("coverImage", "trackImage"):
        url = (record.get(field) or {}).get("url")
        if url and url not in urls:
            urls.append(url)
    for _, url in collect_record_photos(record):
        if url and url not in urls:
            urls.append(url)

    if not urls:
        return 0

    record_dir = media_root / str(record["id"])
    downloaded = 0
    for idx, url in enumerate(urls, start=1):
        parsed = urllib.parse.urlparse(url)
        name = Path(parsed.path).name or f"media_{idx}"
        dest = record_dir / name
        if dest.exists() and dest.stat().st_size > 0:
            continue
        atomic_write_bytes(dest, client.download_bytes(url))
        downloaded += 1
    return downloaded


def fetch_missing_records(
    client: TrailWatchClient,
    items: list[dict],
    records_dir: Path,
    workers: int,
    force: bool,
) -> tuple[int, int, list[tuple[int, str]]]:
    records_dir.mkdir(parents=True, exist_ok=True)
    to_fetch: list[int] = []
    cached = 0

    for item in items:
        rid = int(item["id"])
        dest = records_dir / f"{rid}.json"
        if not force and load_valid_json(dest) is not None:
            cached += 1
        else:
            to_fetch.append(rid)

    if not to_fetch:
        return 0, cached, []

    fetched = 0
    failures: list[tuple[int, str]] = []
    total_to_fetch = len(to_fetch)

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        future_map = {
            pool.submit(client.get_record, rid): rid for rid in to_fetch
        }
        for idx, future in enumerate(as_completed(future_map), start=1):
            rid = future_map[future]
            try:
                detail = future.result()
                write_json(records_dir / f"{rid}.json", detail)
                fetched += 1
            except Exception as err:
                failures.append((rid, str(err)))

            if idx % 25 == 0 or idx == total_to_fetch:
                print(
                    f"Detail progress: {idx}/{total_to_fetch} "
                    f"(fetched={fetched}, failed={len(failures)})",
                    flush=True,
                )

    return fetched, cached, failures


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Fetch all TrailWatch activity records to JSON, GPX, and CSV."
    )
    parser.add_argument("--output", default="output", help="Output directory")
    parser.add_argument("--env", default=".env", help="Path to .env credentials file")
    parser.add_argument(
        "--workers", type=int, default=5, help="Concurrent detail fetch workers"
    )
    parser.add_argument(
        "--force", action="store_true", help="Re-fetch cached records and overwrite GPX"
    )
    parser.add_argument("--no-gpx", action="store_true", help="Skip GPX generation")
    parser.add_argument(
        "--download-media",
        action="store_true",
        help="Download cover/track images and photos",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Optional max number of records to process",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    env_path = Path(args.env)
    cfg = load_config(env_path)

    client = TrailWatchClient(
        access_token=cfg["TRAILWATCH_ACCESS_TOKEN"],
        refresh_token=cfg["TRAILWATCH_REFRESH_TOKEN"],
        csrf_token=cfg["TRAILWATCH_CSRF_TOKEN"],
        env_path=env_path if env_path.exists() else None,
    )

    out_dir = Path(args.output)
    records_dir = out_dir / "records"
    gpx_dir = out_dir / "gpx"
    media_dir = out_dir / "media"

    print("Fetching record index...", flush=True)
    items = client.list_records(limit=100)
    if args.limit is not None:
        items = items[: max(0, args.limit)]
    write_json(out_dir / "index.json", items)
    print(f"Indexed {len(items)} records.", flush=True)

    fetched, cached, failures = fetch_missing_records(
        client, items, records_dir, workers=args.workers, force=args.force
    )
    print(
        f"Details complete: fetched={fetched}, cached={cached}, "
        f"failed={len(failures)}, token_refreshes={client.refreshed_count}",
        flush=True,
    )

    loaded_records: list[dict] = []
    for item in items:
        rec = load_valid_json(records_dir / f"{item['id']}.json")
        if rec is not None:
            loaded_records.append(rec)

    gpx_written = 0
    gpx_skipped_empty = 0
    if not args.no_gpx:
        gpx_dir.mkdir(parents=True, exist_ok=True)
        for rec in loaded_records:
            dest = gpx_dir / gpx_filename(rec)
            if not args.force and dest.exists() and dest.stat().st_size > 0:
                continue
            gpx_xml = build_gpx(rec)
            if gpx_xml is None:
                gpx_skipped_empty += 1
                continue
            atomic_write_text(dest, gpx_xml)
            gpx_written += 1

    write_summary_csv(out_dir / "summary.csv", loaded_records)
    print(
        f"Exports ready: summary.csv ({len(loaded_records)} rows), "
        f"gpx_written={gpx_written}, gpx_empty_tracks={gpx_skipped_empty}",
        flush=True,
    )

    if args.download_media:
        media_downloaded = 0
        for rec in loaded_records:
            media_downloaded += download_record_media(client, rec, media_dir)
        print(f"Media downloaded: {media_downloaded} file(s)", flush=True)

    if failures:
        print("Failed records:", file=sys.stderr)
        for rid, msg in failures:
            print(f"  - {rid}: {msg}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
