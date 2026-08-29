from __future__ import annotations

import argparse
import io
import json
import re
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from PIL import Image


def parse_size(value: str | None, fallback: tuple[int, int]) -> tuple[int, int]:
    if not value:
        return fallback
    match = re.fullmatch(r"\s*(\d+)x(\d+)\s*", value.lower())
    if not match:
        return fallback
    return int(match.group(1)), int(match.group(2))


def safe_slug(value: str, fallback: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", value.strip()).strip("-._")
    return slug[:80] or fallback


def write_png_to_zip(archive: zipfile.ZipFile, image: Image.Image, arcname: str) -> None:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    archive.writestr(arcname, buffer.getvalue())


def add_existing_file(
    archive: zipfile.ZipFile,
    local_path: str | None,
    arcname: str,
    files: list[dict[str, str]],
    role: str,
) -> bool:
    if not local_path:
        return False
    path = Path(local_path)
    if not path.exists() or not path.is_file():
        return False
    archive.write(path, arcname)
    files.append({"role": role, "path": arcname})
    return True


def load_sheet_frames(
    local_path: str | None,
    frame_size: tuple[int, int],
    expected_frames: int,
) -> list[Image.Image]:
    if not local_path or expected_frames <= 0:
        return []
    path = Path(local_path)
    if not path.exists() or not path.is_file():
        return []

    image = Image.open(path).convert("RGBA")
    frame_w, frame_h = frame_size
    width, height = image.size
    if frame_w <= 0 or frame_h <= 0 or width < frame_w or height < frame_h:
        return []

    frames: list[Image.Image] = []
    for top in range(0, height - frame_h + 1, frame_h):
        for left in range(0, width - frame_w + 1, frame_w):
            if len(frames) >= expected_frames:
                return frames
            frame = image.crop((left, top, left + frame_w, top + frame_h))
            frames.append(frame)
    return frames


def write_frames(
    archive: zipfile.ZipFile,
    frames: list[Image.Image],
    folder: str,
) -> list[str]:
    paths: list[str] = []
    for index, frame in enumerate(frames, start=1):
        arcname = f"{folder}/frame-{index:03d}.png"
        write_png_to_zip(archive, frame, arcname)
        paths.append(arcname)
    return paths


def save_horizontal_sheet(
    archive: zipfile.ZipFile,
    frames: list[Image.Image],
    frame_size: tuple[int, int],
    arcname: str,
) -> None:
    frame_w, frame_h = frame_size
    sheet = Image.new("RGBA", (frame_w * len(frames), frame_h), (0, 0, 0, 0))
    for index, frame in enumerate(frames):
        sheet.alpha_composite(frame, (index * frame_w, 0))
    write_png_to_zip(archive, sheet, arcname)


def sanitized_state(state: dict[str, Any]) -> dict[str, Any]:
    hidden_keys = {
        "sourcePath",
        "masterLocalPath",
        "runtimeLocalPath",
        "contactSheetLocalPath",
        "animatedPreviewLocalPath",
        "validationReportLocalPath",
    }
    return {key: value for key, value in state.items() if key not in hidden_keys}


def sanitized_reference(reference: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in reference.items() if key not in {"localPath", "sourcePath"}}


def build_package(spec: dict[str, Any], output: Path) -> dict[str, Any]:
    character = spec["character"]
    master_size = parse_size(character.get("masterFrame"), (256, 256))
    runtime_size = parse_size(character.get("runtimeFrame"), (128, 128))
    character_folder = safe_slug(
        str(spec.get("runtimeFolder") or character.get("id") or character.get("displayName") or "character"),
        "character",
    )
    package_files: list[dict[str, str]] = []
    manifest_states: list[dict[str, Any]] = []
    manifest_references: list[dict[str, Any]] = []
    runtime_asset_states: list[dict[str, Any]] = []

    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for state in spec.get("states", []):
            state_name = safe_slug(state.get("state", "state"), "state")
            state_manifest = sanitized_state(state)
            state_manifest["files"] = {}
            state_manifest["frames"] = {}
            expected_frames = int(state.get("frameCount") or state.get("expectedFrames") or 0)

            files: list[dict[str, str]] = []
            master_frame_images: list[Image.Image] = []
            runtime_frame_images: list[Image.Image] = []
            if add_existing_file(
                archive,
                state.get("masterLocalPath"),
                f"states/{state_name}/sheet-master.png",
                files,
                "masterSheet",
            ):
                state_manifest["files"]["masterSheet"] = f"states/{state_name}/sheet-master.png"
                master_frame_images = load_sheet_frames(
                    state.get("masterLocalPath"),
                    master_size,
                    expected_frames,
                )
                master_frames = write_frames(archive, master_frame_images, f"states/{state_name}/frames-master")
                state_manifest["frames"]["master"] = master_frames
                package_files.extend({"role": "masterFrame", "path": path} for path in master_frames)

            if add_existing_file(
                archive,
                state.get("runtimeLocalPath"),
                f"states/{state_name}/sheet-runtime.png",
                files,
                "runtimeSheet",
            ):
                state_manifest["files"]["runtimeSheet"] = f"states/{state_name}/sheet-runtime.png"
                runtime_frame_images = load_sheet_frames(
                    state.get("runtimeLocalPath"),
                    runtime_size,
                    expected_frames,
                )
                runtime_frames = write_frames(archive, runtime_frame_images, f"states/{state_name}/frames-runtime")
                state_manifest["frames"]["runtime"] = runtime_frames
                package_files.extend({"role": "runtimeFrame", "path": path} for path in runtime_frames)

            if not runtime_frame_images and master_frame_images:
                runtime_frame_images = [
                    frame.resize(runtime_size, Image.Resampling.NEAREST)
                    for frame in master_frame_images
                ]
                runtime_sheet_path = f"states/{state_name}/sheet-runtime.png"
                save_horizontal_sheet(archive, runtime_frame_images, runtime_size, runtime_sheet_path)
                state_manifest["files"]["runtimeSheet"] = runtime_sheet_path
                files.append({"role": "runtimeSheet", "path": runtime_sheet_path})
                runtime_frames = write_frames(archive, runtime_frame_images, f"states/{state_name}/frames-runtime")
                state_manifest["frames"]["runtime"] = runtime_frames
                package_files.extend({"role": "runtimeFrame", "path": path} for path in runtime_frames)

            direct_sheet_path = f"{character_folder}/{state_name}.png"
            direct_frame_folder = f"{character_folder}/frames/{state_name}"
            direct_frame_paths: list[str] = []
            if runtime_frame_images:
                save_horizontal_sheet(archive, runtime_frame_images, runtime_size, direct_sheet_path)
                package_files.append({"role": "runtimeAssetSheet", "path": direct_sheet_path})
                direct_frame_paths = write_frames(archive, runtime_frame_images, direct_frame_folder)
                package_files.extend({"role": "runtimeAssetFrame", "path": path} for path in direct_frame_paths)
            elif add_existing_file(
                archive,
                state.get("runtimeLocalPath"),
                direct_sheet_path,
                package_files,
                "runtimeAssetSheet",
            ):
                direct_frame_paths = []

            if direct_sheet_path in {item["path"] for item in package_files}:
                state_manifest["runtimeAssets"] = {
                    "sheet": direct_sheet_path,
                    "frames": direct_frame_paths,
                }
                runtime_asset_states.append({
                    "state": state_name,
                    "sheet": direct_sheet_path,
                    "frames": direct_frame_paths,
                    "frameCount": len(runtime_frame_images) or expected_frames,
                    "fps": int(state.get("fps") or 0),
                })

            optional_files = [
                ("contactSheetLocalPath", "preview-contact.png", "contactSheet"),
                ("animatedPreviewLocalPath", "preview.gif", "animatedPreview"),
                ("validationReportLocalPath", "validation.json", "validationReport"),
            ]
            for key, filename, role in optional_files:
                arcname = f"states/{state_name}/{filename}"
                if add_existing_file(archive, state.get(key), arcname, files, role):
                    state_manifest["files"][role] = arcname

            package_files.extend(files)
            manifest_states.append(state_manifest)

        for index, reference in enumerate(spec.get("references", []), start=1):
            reference_manifest = sanitized_reference(reference)
            extension = Path(reference.get("localPath") or "").suffix.lower() or ".png"
            title = safe_slug(reference.get("title") or f"reference-{index}", f"reference-{index}")
            arcname = f"references/{index:03d}-{title}{extension}"
            files: list[dict[str, str]] = []
            if add_existing_file(archive, reference.get("localPath"), arcname, files, "reference"):
                reference_manifest["file"] = arcname
                package_files.extend(files)
            manifest_references.append(reference_manifest)

        runtime_manifest_path = f"{character_folder}/manifest.json"
        runtime_manifest = {
            "schemaVersion": 1,
            "characterId": character.get("id"),
            "displayName": character.get("displayName"),
            "frameSize": list(runtime_size),
            "states": runtime_asset_states,
        }
        archive.writestr(runtime_manifest_path, json.dumps(runtime_manifest, ensure_ascii=False, indent=2))
        package_files.append({"role": "runtimeAssetManifest", "path": runtime_manifest_path})

        manifest = {
            "schemaVersion": 1,
            "exportedAt": spec.get("exportedAt") or datetime.now(UTC).isoformat(),
            "backend": spec.get("backend"),
            "include": spec.get("include"),
            "character": character,
            "states": manifest_states,
            "references": manifest_references,
            "runtimeAssets": {
                "folder": character_folder,
                "frameSize": list(runtime_size),
                "states": runtime_asset_states,
            },
            "packageFiles": package_files,
        }
        if spec.get("supabase"):
            manifest["supabase"] = spec["supabase"]
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))

    return {
        "output": output.as_posix(),
        "bytes": output.stat().st_size,
        "states": len(manifest_states),
        "references": len(manifest_references),
        "files": len(package_files) + 1,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export an approved sprite character package.")
    parser.add_argument("--spec", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    spec = json.loads(args.spec.read_text(encoding="utf-8"))
    result = build_package(spec, args.output)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
