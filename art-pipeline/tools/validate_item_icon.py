from __future__ import annotations

import argparse
import json
from collections import deque
from pathlib import Path

from PIL import Image


def alpha_bbox(image: Image.Image, threshold: int) -> tuple[int, int, int, int] | None:
    mask = image.getchannel("A").point(lambda value: 255 if value > threshold else 0)
    return mask.getbbox()


def component_count(image: Image.Image, threshold: int) -> int:
    pixels = image.load()
    width, height = image.size
    visited: set[tuple[int, int]] = set()
    total = 0
    for y in range(height):
        for x in range(width):
            if (x, y) in visited or pixels[x, y][3] <= threshold:
                continue
            total += 1
            queue: deque[tuple[int, int]] = deque([(x, y)])
            visited.add((x, y))
            while queue:
                cx, cy = queue.popleft()
                for dx, dy in ((-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)):
                    nx, ny = cx + dx, cy + dy
                    if nx < 0 or ny < 0 or nx >= width or ny >= height or (nx, ny) in visited:
                        continue
                    if pixels[nx, ny][3] > threshold:
                        visited.add((nx, ny))
                        queue.append((nx, ny))
    return total


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate a normalized 512x512 item icon.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output-dir", default="art-pipeline/previews", type=Path)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--min-margin", default=40, type=int)
    parser.add_argument("--max-center-offset", default=16, type=int)
    args = parser.parse_args()

    image = Image.open(args.input).convert("RGBA")
    width, height = image.size
    bbox = alpha_bbox(image, args.alpha_threshold)
    warnings: list[str] = []
    checks = {
        "size": [width, height] == [512, 512],
        "rgba": image.mode == "RGBA",
        "transparent_corners": all(image.getpixel(point)[3] <= args.alpha_threshold for point in ((0, 0), (width - 1, 0), (0, height - 1), (width - 1, height - 1))),
        "has_foreground": bbox is not None,
        "safe_margin": False,
        "centered": False,
    }
    details: dict[str, object] = {"size": [width, height], "bbox": bbox, "componentCount": 0, "margins": None, "centerOffset": None}
    if bbox:
        left, top, right, bottom = bbox
        margins = [left, top, width - right, height - bottom]
        center_offset = [round(((left + right) / 2) - width / 2, 2), round(((top + bottom) / 2) - height / 2, 2)]
        details["margins"] = margins
        details["centerOffset"] = center_offset
        details["componentCount"] = component_count(image, args.alpha_threshold)
        checks["safe_margin"] = min(margins) >= args.min_margin
        checks["centered"] = max(abs(value) for value in center_offset) <= args.max_center_offset

    if not checks["size"]:
        warnings.append("icon must be exactly 512x512")
    if not checks["transparent_corners"]:
        warnings.append("background is still opaque at a canvas corner")
    if not checks["has_foreground"]:
        warnings.append("no foreground pixels found")
    if bbox and not checks["safe_margin"]:
        warnings.append("foreground is too close to the canvas edge")
    if bbox and not checks["centered"]:
        warnings.append("foreground is not centered")

    report = {"pass": all(checks.values()), "checks": checks, "details": details, "warnings": warnings, "input": str(args.input)}
    args.output_dir.mkdir(parents=True, exist_ok=True)
    report_path = args.output_dir / "icon-validation.json"
    report["outputs"] = {"report": str(report_path)}
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
