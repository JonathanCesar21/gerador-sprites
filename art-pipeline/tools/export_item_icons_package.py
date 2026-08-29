from __future__ import annotations

import argparse
import csv
import io
import json
import re
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


CSV_COLUMNS = [
    "item_key",
    "nome",
    "classe",
    "familia",
    "slot",
    "faixa_fase",
    "efeito",
    "prompt_visual",
    "status",
    "version",
    "icon_file",
    "validation_report_file",
]


def safe_slug(value: str, fallback: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", value.strip()).strip("-._")
    return slug[:80] or fallback


def add_existing_file(
    archive: zipfile.ZipFile,
    local_path: str | None,
    archive_path: str,
    package_files: list[dict[str, str]],
    role: str,
) -> bool:
    if not local_path:
        return False
    path = Path(local_path)
    if not path.exists() or not path.is_file():
        return False
    archive.write(path, archive_path)
    package_files.append({"role": role, "path": archive_path})
    return True


def csv_text(items: list[dict[str, Any]]) -> str:
    buffer = io.StringIO(newline="")
    writer = csv.DictWriter(buffer, fieldnames=CSV_COLUMNS, lineterminator="\r\n")
    writer.writeheader()
    for item in items:
        icon = item.get("icon") or {}
        report = item.get("validationReport") or {}
        writer.writerow({
            "item_key": item.get("itemKey", ""),
            "nome": item.get("name", ""),
            "classe": item.get("itemClass", ""),
            "familia": item.get("family", ""),
            "slot": item.get("slot", ""),
            "faixa_fase": item.get("phaseRange", ""),
            "efeito": item.get("effect", ""),
            "prompt_visual": item.get("visualPrompt", ""),
            "status": item.get("status", ""),
            "version": item.get("version", ""),
            "icon_file": icon.get("file", ""),
            "validation_report_file": report.get("file", ""),
        })
    return buffer.getvalue()


def build_package(spec: dict[str, Any], output: Path) -> dict[str, Any]:
    package_files: list[dict[str, str]] = []
    manifest_items: list[dict[str, Any]] = []
    missing_items: list[dict[str, str]] = []
    used_slugs: set[str] = set()

    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for index, source_item in enumerate(spec.get("items", []), start=1):
            item = {
                key: value
                for key, value in source_item.items()
                if key not in {"localPath", "validationReportLocalPath"}
            }
            base_slug = safe_slug(str(item.get("itemKey") or f"item-{index}"), f"item-{index}")
            slug = base_slug
            suffix = 2
            while slug in used_slugs:
                slug = f"{base_slug}-{suffix}"
                suffix += 1
            used_slugs.add(slug)

            icon = item.get("icon")
            if icon and add_existing_file(
                archive,
                source_item.get("localPath"),
                icon["file"],
                package_files,
                "icon",
            ):
                item["icon"] = {**icon, "file": f"icons/{slug}.png"}
                package_files[-1]["path"] = item["icon"]["file"]
            else:
                item["icon"] = None
                missing_items.append({
                    "itemKey": str(item.get("itemKey") or ""),
                    "name": str(item.get("name") or ""),
                    "status": str(item.get("status") or ""),
                })

            report = item.get("validationReport")
            if report and add_existing_file(
                archive,
                source_item.get("validationReportLocalPath"),
                report["file"],
                package_files,
                "validationReport",
            ):
                item["validationReport"] = {**report, "file": f"validation/{slug}.json"}
                package_files[-1]["path"] = item["validationReport"]["file"]
            else:
                item["validationReport"] = None

            manifest_items.append(item)

        archive.writestr("items.json", json.dumps(manifest_items, ensure_ascii=False, indent=2))
        package_files.append({"role": "items", "path": "items.json"})
        archive.writestr("items.csv", csv_text(manifest_items))
        package_files.append({"role": "csv", "path": "items.csv"})

        manifest = {
            "schemaVersion": 1,
            "packageType": "dream-path-item-icons",
            "exportedAt": spec.get("exportedAt") or datetime.now(UTC).isoformat(),
            "backend": spec.get("backend"),
            "iconFormat": {
                "width": 512,
                "height": 512,
                "format": "png",
                "background": "transparent",
            },
            "csvColumns": CSV_COLUMNS,
            "items": manifest_items,
            "missingItems": missing_items,
            "packageFiles": package_files,
        }
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        package_files.append({"role": "manifest", "path": "manifest.json"})

    return {
        "output": output.as_posix(),
        "bytes": output.stat().st_size,
        "items": len(manifest_items),
        "icons": len(manifest_items) - len(missing_items),
        "missing": len(missing_items),
        "files": len(package_files),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export the Dream Path item icon catalog.")
    parser.add_argument("--spec", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    spec = json.loads(args.spec.read_text(encoding="utf-8"))
    result = build_package(spec, args.output)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
