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

from PIL import Image


CSV_COLUMNS = [
    "skill_key",
    "nome",
    "classe",
    "familia",
    "tipo",
    "elemento",
    "alvo",
    "frames",
    "fps",
    "grade",
    "tamanho_frame",
    "prompt_visual",
    "status",
    "version",
    "sprite_file",
    "runtime_file",
    "preview_file",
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


def write_png_to_zip(archive: zipfile.ZipFile, image: Image.Image, archive_path: str) -> None:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    archive.writestr(archive_path, buffer.getvalue())


def write_frames(
    archive: zipfile.ZipFile,
    local_path: str | None,
    frame_size: tuple[int, int],
    expected_frames: int,
    folder: str,
    package_files: list[dict[str, str]],
) -> list[str]:
    if not local_path or expected_frames <= 0:
        return []
    path = Path(local_path)
    if not path.exists() or not path.is_file():
        return []
    image = Image.open(path).convert("RGBA")
    frame_w, frame_h = frame_size
    frames: list[str] = []
    for index in range(expected_frames):
        left = index * frame_w
        if left + frame_w > image.width or frame_h > image.height:
            break
        archive_path = f"{folder}/frame-{index + 1:03d}.png"
        write_png_to_zip(archive, image.crop((left, 0, left + frame_w, frame_h)), archive_path)
        package_files.append({"role": "masterFrame", "path": archive_path})
        frames.append(archive_path)
    return frames


def csv_text(skills: list[dict[str, Any]]) -> str:
    buffer = io.StringIO(newline="")
    writer = csv.DictWriter(buffer, fieldnames=CSV_COLUMNS, lineterminator="\r\n")
    writer.writeheader()
    for skill in skills:
        sprite = skill.get("sprite") or {}
        runtime = skill.get("runtimeSprite") or {}
        preview = skill.get("preview") or {}
        report = skill.get("validationReport") or {}
        writer.writerow({
            "skill_key": skill.get("skillKey", ""),
            "nome": skill.get("name", ""),
            "classe": skill.get("skillClass", ""),
            "familia": skill.get("family", ""),
            "tipo": skill.get("vfxType", ""),
            "elemento": skill.get("element", ""),
            "alvo": skill.get("target", ""),
            "frames": skill.get("frameCount", ""),
            "fps": skill.get("fps", ""),
            "grade": skill.get("grid", ""),
            "tamanho_frame": skill.get("frameSize", ""),
            "prompt_visual": skill.get("visualPrompt", ""),
            "status": skill.get("status", ""),
            "version": skill.get("version", ""),
            "sprite_file": sprite.get("file", ""),
            "runtime_file": runtime.get("file", ""),
            "preview_file": preview.get("file", ""),
            "validation_report_file": report.get("file", ""),
        })
    return buffer.getvalue()


def build_package(spec: dict[str, Any], output: Path) -> dict[str, Any]:
    package_files: list[dict[str, str]] = []
    manifest_skills: list[dict[str, Any]] = []
    missing_skills: list[dict[str, str]] = []
    output.parent.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for index, source_skill in enumerate(spec.get("skills", []), start=1):
            skill = {key: value for key, value in source_skill.items() if not key.endswith("LocalPath") and key not in {"localPath"}}
            slug = safe_slug(str(skill.get("skillKey") or f"skill-{index}"), f"skill-{index}")
            sprite = skill.get("sprite")
            if sprite and add_existing_file(archive, source_skill.get("localPath"), sprite["file"], package_files, "masterSheet"):
                frame_size = tuple(int(part) for part in str(skill.get("frameSize") or "256x256").split("x", 1))
                frames = write_frames(
                    archive,
                    source_skill.get("localPath"),
                    frame_size,
                    int(skill.get("frameCount") or 0),
                    f"sprites/{slug}/frames-master",
                    package_files,
                )
                skill["sprite"] = {**sprite, "file": f"sprites/{slug}/sheet-master.png", "frames": frames}
            else:
                skill["sprite"] = None
                missing_skills.append({
                    "skillKey": str(skill.get("skillKey") or ""),
                    "name": str(skill.get("name") or ""),
                    "status": str(skill.get("status") or ""),
                })

            file_fields = [
                ("runtimeSprite", "runtimeLocalPath", "runtimeSheet"),
                ("preview", "previewLocalPath", "preview"),
                ("contactSheet", "contactLocalPath", "contactSheet"),
                ("validationReport", "validationReportLocalPath", "validationReport"),
                ("rawSource", "rawLocalPath", "rawSource"),
            ]
            for field, local_field, role in file_fields:
                file_spec = skill.get(field)
                if not file_spec or not add_existing_file(archive, source_skill.get(local_field), file_spec["file"], package_files, role):
                    skill[field] = None

            manifest_skills.append(skill)

        archive.writestr("skills.json", json.dumps(manifest_skills, ensure_ascii=False, indent=2))
        package_files.append({"role": "skills", "path": "skills.json"})
        archive.writestr("skills.csv", csv_text(manifest_skills))
        package_files.append({"role": "csv", "path": "skills.csv"})

        manifest = {
            "schemaVersion": 1,
            "packageType": "dream-path-skill-vfx",
            "exportedAt": spec.get("exportedAt") or datetime.now(UTC).isoformat(),
            "backend": spec.get("backend"),
            "spriteFormat": spec.get("spriteFormat"),
            "csvColumns": CSV_COLUMNS,
            "skills": manifest_skills,
            "missingSkills": missing_skills,
            "packageFiles": package_files,
        }
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        package_files.append({"role": "manifest", "path": "manifest.json"})

    return {
        "output": output.as_posix(),
        "bytes": output.stat().st_size,
        "skills": len(manifest_skills),
        "sprites": len(manifest_skills) - len(missing_skills),
        "missing": len(missing_skills),
        "files": len(package_files),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export the Dream Path skill VFX catalog.")
    parser.add_argument("--spec", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    spec = json.loads(args.spec.read_text(encoding="utf-8"))
    result = build_package(spec, args.output)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
