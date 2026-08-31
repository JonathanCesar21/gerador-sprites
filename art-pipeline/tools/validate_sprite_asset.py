from __future__ import annotations

import argparse
import json
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from statistics import median
from typing import Iterable

from PIL import Image


@dataclass(frozen=True)
class FrameReport:
    index: int
    bbox: tuple[int, int, int, int] | None
    apparent_bbox: tuple[int, int, int, int] | None
    apparent_height: int | None
    opaque_pixels: int
    component_count: int
    secondary_opaque_pixels: int
    edge_fringe_candidates: int
    min_margin: int | None
    feet_y: int | None
    feet_delta: int | None
    touches_edge: bool
    pass_margin: bool
    pass_feet_y: bool
    warnings: list[str]


def is_light_neutral_pixel(pixel: tuple[int, int, int, int], threshold: int, lightness: int, chroma: int) -> bool:
    r, g, b, a = pixel
    return a > threshold and max(r, g, b) - min(r, g, b) <= chroma and (r + g + b) / 3 >= lightness


def has_transparent_neighbor(frame: Image.Image, x: int, y: int, radius: int, threshold: int) -> bool:
    pixels = frame.load()
    width, height = frame.size
    for ny in range(max(0, y - radius), min(height, y + radius + 1)):
        for nx in range(max(0, x - radius), min(width, x + radius + 1)):
            if nx == x and ny == y:
                continue
            if pixels[nx, ny][3] <= threshold:
                return True
    return False


def count_edge_fringe_candidates(
    frame: Image.Image,
    threshold: int,
    lightness: int,
    chroma: int,
    radius: int,
) -> int:
    pixels = frame.load()
    width, height = frame.size
    total = 0
    for y in range(height):
        for x in range(width):
            if is_light_neutral_pixel(pixels[x, y], threshold, lightness, chroma):
                if has_transparent_neighbor(frame, x, y, radius, threshold):
                    total += 1
    return total


def parse_size(value: str) -> tuple[int, int]:
    parts = value.lower().split("x", 1)
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("Use WIDTHxHEIGHT, for example 256x256.")
    try:
        width = int(parts[0])
        height = int(parts[1])
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Frame size must contain integers.") from exc
    if width <= 0 or height <= 0:
        raise argparse.ArgumentTypeError("Frame size must be positive.")
    return width, height


def alpha_bbox(frame: Image.Image, threshold: int) -> tuple[int, int, int, int] | None:
    alpha = frame.getchannel("A")
    mask = alpha.point(lambda value: 255 if value > threshold else 0)
    return mask.getbbox()


def dense_alpha_bbox(
    frame: Image.Image,
    threshold: int,
    density_ratio: float,
    min_pixels: int,
) -> tuple[int, int, int, int] | None:
    full_bbox = alpha_bbox(frame, threshold)
    if full_bbox is None:
        return None

    left, top, right, bottom = full_bbox
    pixels = frame.load()
    column_counts = {x: 0 for x in range(left, right)}
    row_counts = {y: 0 for y in range(top, bottom)}

    for y in range(top, bottom):
        for x in range(left, right):
            if pixels[x, y][3] > threshold:
                column_counts[x] += 1
                row_counts[y] += 1

    max_column = max(column_counts.values(), default=0)
    max_row = max(row_counts.values(), default=0)
    column_threshold = max(min_pixels, round(max_column * density_ratio))
    row_threshold = max(min_pixels, round(max_row * density_ratio))
    dense_columns = [x for x, count in column_counts.items() if count >= column_threshold]
    dense_rows = [y for y, count in row_counts.items() if count >= row_threshold]
    if not dense_columns or not dense_rows:
        return full_bbox

    return (
        min(dense_columns),
        min(dense_rows),
        max(dense_columns) + 1,
        max(dense_rows) + 1,
    )


def count_opaque(frame: Image.Image, threshold: int) -> int:
    alpha = frame.getchannel("A")
    data = alpha.get_flattened_data() if hasattr(alpha, "get_flattened_data") else alpha.getdata()
    return sum(1 for value in data if value > threshold)


def alpha_components(frame: Image.Image, threshold: int) -> list[list[tuple[int, int]]]:
    pixels = frame.load()
    width, height = frame.size
    visited: set[tuple[int, int]] = set()
    components: list[list[tuple[int, int]]] = []
    neighbors = (
        (-1, -1), (0, -1), (1, -1),
        (-1, 0), (1, 0),
        (-1, 1), (0, 1), (1, 1),
    )

    for y in range(height):
        for x in range(width):
            if (x, y) in visited or pixels[x, y][3] <= threshold:
                continue

            component: list[tuple[int, int]] = []
            queue: deque[tuple[int, int]] = deque([(x, y)])
            visited.add((x, y))

            while queue:
                cx, cy = queue.popleft()
                component.append((cx, cy))
                for dx, dy in neighbors:
                    nx, ny = cx + dx, cy + dy
                    if nx < 0 or ny < 0 or nx >= width or ny >= height or (nx, ny) in visited:
                        continue
                    if pixels[nx, ny][3] > threshold:
                        visited.add((nx, ny))
                        queue.append((nx, ny))

            components.append(component)

    return components


def split_frames(image: Image.Image, frame_size: tuple[int, int]) -> list[Image.Image]:
    frame_w, frame_h = frame_size
    width, height = image.size
    frames: list[Image.Image] = []
    for top in range(0, height, frame_h):
        for left in range(0, width, frame_w):
            frames.append(image.crop((left, top, left + frame_w, top + frame_h)))
    return frames


def frame_report(
    frame: Image.Image,
    index: int,
    alpha_threshold: int,
    min_margin: int,
    expected_feet_y: int,
    feet_tolerance: int,
    fringe_lightness: int,
    fringe_chroma: int,
    fringe_radius: int,
    max_edge_fringe_candidates: int,
    max_secondary_component_pixels: int,
    scale_density_ratio: float,
    scale_min_pixels: int,
    check_feet_y: bool = True,
) -> FrameReport:
    bbox = alpha_bbox(frame, alpha_threshold)
    opaque_pixels = count_opaque(frame, alpha_threshold)
    components = sorted(alpha_components(frame, alpha_threshold), key=len, reverse=True)
    component_count = len(components)
    secondary_opaque_pixels = sum(len(component) for component in components[1:])
    warnings: list[str] = []

    if bbox is None:
        return FrameReport(
            index=index,
            bbox=None,
            apparent_bbox=None,
            apparent_height=None,
            opaque_pixels=0,
            component_count=0,
            secondary_opaque_pixels=0,
            edge_fringe_candidates=0,
            min_margin=None,
            feet_y=None,
            feet_delta=None,
            touches_edge=False,
            pass_margin=False,
            pass_feet_y=False,
            warnings=["empty frame"],
        )

    apparent_bbox = dense_alpha_bbox(
        frame,
        threshold=alpha_threshold,
        density_ratio=scale_density_ratio,
        min_pixels=scale_min_pixels,
    )
    apparent_height = apparent_bbox[3] - apparent_bbox[1] if apparent_bbox else None
    left, top, right, bottom = bbox
    width, height = frame.size
    margins = [left, top, width - right, height - bottom]
    actual_min_margin = min(margins)
    feet_y = bottom - 1
    feet_delta = abs(feet_y - expected_feet_y) if check_feet_y else None
    edge_fringe_candidates = count_edge_fringe_candidates(
        frame,
        threshold=alpha_threshold,
        lightness=fringe_lightness,
        chroma=fringe_chroma,
        radius=fringe_radius,
    )
    touches_edge = left <= 0 or top <= 0 or right >= width or bottom >= height
    pass_margin = actual_min_margin >= min_margin
    pass_feet_y = not check_feet_y or feet_delta <= feet_tolerance

    if touches_edge:
        warnings.append("opaque pixels touch frame edge")
    if not pass_margin:
        warnings.append(f"minimum transparent margin below {min_margin}px")
    if check_feet_y and not pass_feet_y:
        warnings.append(f"feet baseline differs from expected Y={expected_feet_y} by {feet_delta}px")
    if edge_fringe_candidates > max_edge_fringe_candidates:
        warnings.append(f"possible light matte fringe: {edge_fringe_candidates} edge pixels")
    if secondary_opaque_pixels > max_secondary_component_pixels:
        warnings.append(f"large disconnected sprite fragments: {secondary_opaque_pixels} pixels")

    return FrameReport(
        index=index,
        bbox=bbox,
        apparent_bbox=apparent_bbox,
        apparent_height=apparent_height,
        opaque_pixels=opaque_pixels,
        component_count=component_count,
        secondary_opaque_pixels=secondary_opaque_pixels,
        edge_fringe_candidates=edge_fringe_candidates,
        min_margin=actual_min_margin,
        feet_y=feet_y,
        feet_delta=feet_delta,
        touches_edge=touches_edge,
        pass_margin=pass_margin,
        pass_feet_y=pass_feet_y,
        warnings=warnings,
    )


def image_has_transparent_corners(image: Image.Image, alpha_threshold: int) -> bool:
    width, height = image.size
    corners = [
        image.getpixel((0, 0))[3],
        image.getpixel((width - 1, 0))[3],
        image.getpixel((0, height - 1))[3],
        image.getpixel((width - 1, height - 1))[3],
    ]
    return all(value <= alpha_threshold for value in corners)


def likely_checkerboard_background(image: Image.Image, alpha_threshold: int) -> bool:
    if image.mode != "RGBA":
        return False

    width, height = image.size
    sample_points = []
    step_x = max(1, width // 16)
    step_y = max(1, height // 16)
    for y in range(0, height, step_y):
        for x in range(0, width, step_x):
            r, g, b, a = image.getpixel((x, y))
            if a > alpha_threshold:
                sample_points.append((r, g, b))

    if len(sample_points) < 24:
        return False

    common = {}
    for rgb in sample_points:
        common[rgb] = common.get(rgb, 0) + 1
    top = sorted(common.values(), reverse=True)[:2]
    return len(top) == 2 and sum(top) / len(sample_points) > 0.65


def save_contact_sheet(frames: list[Image.Image], output: Path) -> None:
    frame_w, frame_h = frames[0].size
    sheet = Image.new("RGBA", (frame_w * len(frames), frame_h), (0, 0, 0, 0))
    for index, frame in enumerate(frames):
        sheet.alpha_composite(frame, (frame_w * index, 0))
    sheet.save(output)


def save_upscaled_preview(image: Image.Image, output: Path, scale: int) -> None:
    width, height = image.size
    image.resize((width * scale, height * scale), Image.Resampling.NEAREST).save(output)


def save_runtime_sheet(frames: list[Image.Image], output: Path, runtime_size: tuple[int, int]) -> None:
    resized = [frame.resize(runtime_size, Image.Resampling.NEAREST) for frame in frames]
    frame_w, frame_h = runtime_size
    sheet = Image.new("RGBA", (frame_w * len(resized), frame_h), (0, 0, 0, 0))
    for index, frame in enumerate(resized):
        sheet.alpha_composite(frame, (frame_w * index, 0))
    sheet.save(output)


def save_animated_preview(frames: list[Image.Image], output: Path, scale: int, fps: int) -> None:
    duration_ms = max(1, round(1000 / fps))
    resized = [
        frame.resize((frame.width * scale, frame.height * scale), Image.Resampling.NEAREST)
        for frame in frames
    ]
    resized[0].save(
        output,
        save_all=True,
        append_images=resized[1:],
        duration=duration_ms,
        loop=0,
        disposal=2,
        transparency=0,
    )


def asdict_reports(reports: Iterable[FrameReport]) -> list[dict]:
    return [
        {
            "index": report.index,
            "bbox": report.bbox,
            "apparentBbox": report.apparent_bbox,
            "apparentHeight": report.apparent_height,
            "opaquePixels": report.opaque_pixels,
            "componentCount": report.component_count,
            "secondaryOpaquePixels": report.secondary_opaque_pixels,
            "edgeFringeCandidates": report.edge_fringe_candidates,
            "minMargin": report.min_margin,
            "feetY": report.feet_y,
            "feetDelta": report.feet_delta,
            "touchesEdge": report.touches_edge,
            "passMargin": report.pass_margin,
            "passFeetY": report.pass_feet_y,
            "warnings": report.warnings,
        }
        for report in reports
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate Dream Path RPG sprite PNG assets.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--entity", required=True)
    parser.add_argument("--state", required=True)
    parser.add_argument("--frame-size", default="256x256", type=parse_size)
    parser.add_argument("--runtime-size", default="128x128", type=parse_size)
    parser.add_argument("--expected-feet-y", default=236, type=int)
    parser.add_argument("--feet-tolerance", default=8, type=int)
    parser.add_argument("--skip-feet-baseline", action="store_true")
    parser.add_argument("--min-margin", default=16, type=int)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--preview-scale", default=4, type=int)
    parser.add_argument("--fps", default=8, type=int)
    parser.add_argument("--expected-frames", default=0, type=int)
    parser.add_argument("--fringe-lightness", default=150, type=int)
    parser.add_argument("--fringe-chroma", default=28, type=int)
    parser.add_argument("--fringe-radius", default=2, type=int)
    parser.add_argument("--max-edge-fringe-candidates", default=96, type=int)
    parser.add_argument("--max-secondary-component-pixels", default=512, type=int)
    parser.add_argument("--target-apparent-height", default=0, type=int)
    parser.add_argument("--target-apparent-height-tolerance", default=18, type=int)
    parser.add_argument("--scale-density-ratio", default=0.12, type=float)
    parser.add_argument("--scale-min-pixels", default=6, type=int)
    parser.add_argument("--output-dir", default=Path("art-pipeline/previews"), type=Path)
    args = parser.parse_args()

    image_path = args.input
    output_dir = args.output_dir
    output_dir.mkdir(parents=True, exist_ok=True)

    image = Image.open(image_path)
    source_mode = image.mode
    if image.mode != "RGBA":
        image = image.convert("RGBA")

    width, height = image.size
    frame_w, frame_h = args.frame_size
    warnings: list[str] = []
    failures: list[str] = []

    if width % frame_w != 0 or height % frame_h != 0:
        failures.append(f"image dimensions {width}x{height} are not multiples of frame size {frame_w}x{frame_h}")

    if source_mode != "RGBA":
        failures.append(f"image mode is {source_mode}; expected RGBA with real alpha")

    if not image_has_transparent_corners(image, args.alpha_threshold):
        failures.append("one or more image corners are not transparent")

    if likely_checkerboard_background(image, args.alpha_threshold):
        failures.append("possible baked checkerboard or opaque background detected")

    frames: list[Image.Image] = []
    reports: list[FrameReport] = []
    max_apparent_height = None
    min_apparent_height = None
    median_apparent_height = None
    scale_diagnostics = {
        "availableFullBbox": [
            max(0, frame_w - (args.min_margin * 2)),
            max(0, args.expected_feet_y - args.min_margin + 1),
        ],
        "requiredFullBboxAtTarget": [],
        "limitingFrames": [],
        "limitingBy": [],
    }
    if not failures or width % frame_w == 0 and height % frame_h == 0:
        frames = split_frames(image, args.frame_size)
        reports = [
            frame_report(
                frame=frame,
                index=index,
                alpha_threshold=args.alpha_threshold,
                min_margin=args.min_margin,
                expected_feet_y=args.expected_feet_y,
                feet_tolerance=args.feet_tolerance,
                fringe_lightness=args.fringe_lightness,
                fringe_chroma=args.fringe_chroma,
                fringe_radius=args.fringe_radius,
                max_edge_fringe_candidates=args.max_edge_fringe_candidates,
                max_secondary_component_pixels=args.max_secondary_component_pixels,
                scale_density_ratio=args.scale_density_ratio,
                scale_min_pixels=args.scale_min_pixels,
                check_feet_y=not args.skip_feet_baseline,
            )
            for index, frame in enumerate(frames)
        ]

        for report in reports:
            if report.touches_edge:
                failures.append(f"frame {report.index}: opaque pixels touch frame edge")
            if not report.pass_margin:
                failures.append(f"frame {report.index}: transparent margin below {args.min_margin}px")
            if not args.skip_feet_baseline and not report.pass_feet_y:
                failures.append(f"frame {report.index}: feet baseline outside tolerance")
            if report.secondary_opaque_pixels > args.max_secondary_component_pixels:
                failures.append(f"frame {report.index}: large disconnected sprite fragments")
            warnings.extend(f"frame {report.index}: {warning}" for warning in report.warnings)

        non_empty = [report for report in reports if report.bbox is not None]
        if args.expected_frames > 0 and len(frames) != args.expected_frames:
            failures.append(f"expected {args.expected_frames} frames, found {len(frames)}")

        empty_frames = [report.index for report in reports if report.bbox is None]
        if empty_frames:
            failures.append(f"empty frames: {', '.join(str(index) for index in empty_frames)}")

        if non_empty:
            widths = [report.bbox[2] - report.bbox[0] for report in non_empty if report.bbox]
            heights = [report.bbox[3] - report.bbox[1] for report in non_empty if report.bbox]
            if max(widths) - min(widths) > frame_w * 0.2:
                warnings.append("frame bounding boxes vary by more than 20% in width")
            if max(heights) - min(heights) > frame_h * 0.2:
                warnings.append("frame bounding boxes vary by more than 20% in height")
            apparent_heights = [report.apparent_height for report in non_empty if report.apparent_height]
            if apparent_heights:
                max_apparent_height = max(apparent_heights)
                min_apparent_height = min(apparent_heights)
                median_apparent_height = median(apparent_heights)
            if apparent_heights and args.target_apparent_height > 0:
                apparent_delta = max(
                    abs(max_apparent_height - args.target_apparent_height),
                    abs(median_apparent_height - args.target_apparent_height),
                )
                if apparent_delta > args.target_apparent_height_tolerance:
                    failures.append(
                        "apparent body scale outside target: "
                        f"dense height range {min_apparent_height}-{max_apparent_height}px, "
                        f"median {median_apparent_height}px, "
                        f"target {args.target_apparent_height}px +/- {args.target_apparent_height_tolerance}px",
                    )
                    limiting_reports = [
                        report for report in non_empty
                        if report.apparent_height == max_apparent_height and report.apparent_bbox and report.bbox
                    ]
                    available_width, available_height = scale_diagnostics["availableFullBbox"]
                    for report in limiting_reports:
                        body_height = report.apparent_height or 0
                        full_width = report.bbox[2] - report.bbox[0]
                        full_height = report.bbox[3] - report.bbox[1]
                        required_width = round(full_width * args.target_apparent_height / body_height)
                        required_height = round(full_height * args.target_apparent_height / body_height)
                        overflow_axes = []
                        if required_width > available_width:
                            overflow_axes.append("width")
                        if required_height > available_height:
                            overflow_axes.append("height")
                        scale_diagnostics["limitingFrames"].append(report.index)
                        scale_diagnostics["requiredFullBboxAtTarget"].append({
                            "frame": report.index,
                            "size": [required_width, required_height],
                            "overflow": overflow_axes,
                        })
                        for axis in overflow_axes:
                            if axis not in scale_diagnostics["limitingBy"]:
                                scale_diagnostics["limitingBy"].append(axis)
                        if overflow_axes:
                            failures.append(
                                f"frame {report.index}: target body scale needs full silhouette "
                                f"{required_width}x{required_height}px, but safe area allows "
                                f"{available_width}x{available_height}px; change the pose/equipment "
                                "instead of shrinking the body",
                            )

    stem = f"{args.entity}-{args.state}"
    contact_path = output_dir / f"{stem}-contact.png"
    preview_path = output_dir / f"{stem}-preview-{args.preview_scale}x.png"
    animated_path = output_dir / f"{stem}-preview.gif"
    animated_upscaled_path = output_dir / f"{stem}-preview-{args.preview_scale}x.gif"
    runtime_path = output_dir / f"{stem}-runtime-sheet.png"
    report_path = output_dir / f"{stem}-validation.json"

    if frames:
        save_contact_sheet(frames, contact_path)
        save_upscaled_preview(Image.open(contact_path).convert("RGBA"), preview_path, args.preview_scale)
        save_animated_preview(frames, animated_path, scale=1, fps=args.fps)
        save_animated_preview(frames, animated_upscaled_path, scale=args.preview_scale, fps=args.fps)
        save_runtime_sheet(frames, runtime_path, args.runtime_size)

    report = {
        "entity": args.entity,
        "state": args.state,
        "input": str(image_path.as_posix()),
        "sourceMode": source_mode,
        "imageSize": [width, height],
        "frameSize": [frame_w, frame_h],
        "runtimeSize": list(args.runtime_size),
        "expectedFrames": args.expected_frames or None,
        "feetBaselineChecked": not args.skip_feet_baseline,
        "frameCount": len(frames),
        "scale": {
            "targetApparentHeight": args.target_apparent_height or None,
            "targetApparentHeightTolerance": args.target_apparent_height_tolerance if args.target_apparent_height > 0 else None,
            "densityRatio": args.scale_density_ratio,
            "minPixels": args.scale_min_pixels,
            "maxApparentHeight": max_apparent_height,
            "minApparentHeight": min_apparent_height,
            "medianApparentHeight": median_apparent_height,
            "availableFullBbox": scale_diagnostics["availableFullBbox"],
            "requiredFullBboxAtTarget": scale_diagnostics["requiredFullBboxAtTarget"],
            "limitingFrames": scale_diagnostics["limitingFrames"],
            "limitingBy": scale_diagnostics["limitingBy"],
        },
        "pass": not failures,
        "failures": failures,
        "warnings": sorted(set(warnings)),
        "manualChecksRequired": [
            "visual identity approval",
            "no duplicated limbs",
            "no clothing, weapon or anatomy drift",
            "facing direction",
            "palette consistency against canonical reference",
            "animation readability in game context",
        ],
        "outputs": {
            "contactSheet": str(contact_path.as_posix()) if frames else None,
            "preview": str(preview_path.as_posix()) if frames else None,
            "animatedPreview": str(animated_path.as_posix()) if frames else None,
            "animatedPreviewUpscaled": str(animated_upscaled_path.as_posix()) if frames else None,
            "runtimeSheet": str(runtime_path.as_posix()) if frames else None,
            "report": str(report_path.as_posix()),
        },
        "frames": asdict_reports(reports),
    }

    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if report["pass"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
