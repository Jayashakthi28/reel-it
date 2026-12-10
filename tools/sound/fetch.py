"""Download the CC0 / public-domain raw material listed in sources.yaml into .cache/raw/.

- Wikimedia Commons: licence is re-checked through the API (extmetadata LicenseShortName). Anything that is not
  CC0 or Public domain aborts the run. Provenance (page URL, author, licence, sha256) -> .cache/raw/sources.lock.json
- Kenney packs: zip downloaded via kenney.nl's public "continue without donating" link; CC0 per License.txt.

Usage: uv run fetch.py
"""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from http.cookiejar import CookieJar
from pathlib import Path

import yaml

from soundlib import HERE, RAW, sha256

UA = {"User-Agent": "reel-it-sound-library/0.1 (open-source build script)"}
API = "https://commons.wikimedia.org/w/api.php"
OK_LICENCES = re.compile(r"^(CC0|Public domain|PD)\b", re.I)


def _get(url: str, opener=None, headers=None, tries=6) -> bytes:
    h = {**UA, **(headers or {})}
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=h)
            with (opener.open(req, timeout=120) if opener else urllib.request.urlopen(req, timeout=120)) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code != 429 or i == tries - 1:
                raise
            time.sleep(10 * (i + 1))
    raise RuntimeError("unreachable")


def strip_html(s: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", s or "")).strip()


def commons_info(title: str) -> dict:
    q = {"action": "query", "titles": title, "prop": "imageinfo", "format": "json",
         "iiprop": "url|extmetadata|size|mime|sha1",
         "iiextmetadatafilter": "LicenseShortName|License|LicenseUrl|UsageTerms|Artist|Credit"}
    d = json.loads(_get(API + "?" + urllib.parse.urlencode(q)))
    page = next(iter(d["query"]["pages"].values()))
    ii = page["imageinfo"][0]
    m = {k: strip_html(v.get("value", "")) for k, v in ii.get("extmetadata", {}).items()}
    return {"title": title, "page": ii["descriptionurl"], "url": ii["url"], "licence": m.get("LicenseShortName", ""),
            "licenceCode": m.get("License", ""), "licenceUrl": m.get("LicenseUrl", ""), "author": m.get("Artist", ""),
            "credit": m.get("Credit", "")}


def fetch_commons(items: dict, lock: dict) -> None:
    out = RAW / "commons"
    out.mkdir(parents=True, exist_ok=True)
    for key, title in items.items():
        info = commons_info(title)
        if not OK_LICENCES.match(info["licence"]):
            raise SystemExit(f"REFUSED {title}: licence '{info['licence']}' is not CC0/PD")
        ext = Path(urllib.parse.urlparse(info["url"]).path).suffix.lower()
        dst = out / f"{key}{ext}"
        if not dst.exists():
            dst.write_bytes(_get(info["url"]))
            time.sleep(1.5)
        lock[f"commons:{key}"] = {**info, "file": str(dst.relative_to(HERE)), "sha256": sha256(dst)}
        print(f"ok  {info['licence']:<14} {key:<16} {title}")


def fetch_kenney(packs: dict, lock: dict) -> None:
    for slug, files in packs.items():
        d = RAW / "kenney" / slug
        z = RAW / "kenney" / f"{slug}.zip"
        if not z.exists():
            cj = CookieJar()
            op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
            page = f"https://kenney.nl/assets/{slug}"
            _get(page, op)
            did = f"assets/{slug}".encode().hex()
            link = json.loads(_get(f"https://kenney.nl/download-link/{did}", op, {"Referer": page}))["url"]
            z.parent.mkdir(parents=True, exist_ok=True)
            z.write_bytes(_get(link, op, {"Referer": page}))
        with zipfile.ZipFile(z) as zf:
            lic = next(n for n in zf.namelist() if n.lower().endswith("license.txt"))
            text = zf.read(lic).decode("utf-8", "replace")
            if "Creative Commons Zero" not in text and "CC0" not in text:
                raise SystemExit(f"REFUSED kenney {slug}: License.txt does not say CC0")
            for f in files:
                member = next(n for n in zf.namelist() if n.endswith("/" + f) or n == f)
                dst = d / f
                if not dst.exists():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    dst.write_bytes(zf.read(member))
                lock[f"kenney:{slug}/{f}"] = {"page": f"https://kenney.nl/assets/{slug}", "licence": "CC0",
                                              "licenceUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
                                              "author": "Kenney Vleugels (kenney.nl)", "zipSha256": sha256(z),
                                              "file": str(dst.relative_to(HERE)), "sha256": sha256(dst)}
        print(f"ok  CC0            kenney/{slug} ({len(files)} files)")


def main() -> None:
    src = yaml.safe_load((HERE / "sources.yaml").read_text())
    lock_p = RAW / "sources.lock.json"
    lock = json.loads(lock_p.read_text()) if lock_p.exists() else {}
    fetch_commons(src.get("commons", {}), lock)
    fetch_kenney(src.get("kenney", {}), lock)
    lock_p.write_text(json.dumps(lock, indent=1, ensure_ascii=False))
    print(f"wrote {lock_p}")


if __name__ == "__main__":
    main()
