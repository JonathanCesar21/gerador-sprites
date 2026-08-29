from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image

from prepare_sprite_frame import alpha_components, clean_sprite_alpha, fit_to_canvas, parse_rgb_color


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


def parse_grid(value: str) -> tuple[int, int]:
    columns, rows = parse_size(value)
    return columns, rows


def split_grid(image: Image.Image, columns: int, rows: int, frames: int) -> list[Image.Image]:
    width, height = image.size
    cells: list[Image.Image] = []
    for index in range(frames):
        column = index % columns
        row = index // columns
        left = round(column * width / columns)
        top = round(row * height / rows)
        right = round((column + 1) * width / columns)
        bottom = round((row + 1) * height / rows)
        cells.append(image.crop((left, top, right, bottom)))
    return cells


def split_existing_horizontal_sheet(
    image: Image.Image,
    canvas_size: tuple[int, int],
    frames: int,
) -> list[Image.Image] | None:
    frame_w, frame_h = canvas_size
    if image.size != (frame_w * frames, frame_h):
        return None
    return [
        image.crop((index * frame_w, 0, (index + 1) * frame_w, frame_h))
        for index in range(frames)
    ]


def remove_border_secondary_components(
    image: Image.Image,
    alpha_threshold: int,
    max_area_ratio: float,
) -> Image.Image:
    rgba = image.copy()
    components = alpha_components(rgba, alpha_threshold)
    if len(components) <= 1:
        return rgba

    largest = max(components, key=len)
    largest_area = len(largest)
    width, height = rgba.size
    pixels = rgba.load()

    for component in components:
        if component is largest:
            continue
        xs = [point[0] for point in component]
        ys = [point[1] for point in component]
        touches_edge = min(xs) <= 0 or min(ys) <= 0 or max(xs) >= width - 1 or max(ys) >= height - 1
        if not touches_edge or len(component) > largest_area * max_area_ratio:
            continue
        for x, y in component:
            r, g, b, _a = pixels[x, y]
            pixels[x, y] = (r, g, b, 0)

    return rgba


def source_edge_sides(image: Image.Image, alpha_threshold: int = 32) -> list[str]:
    pixels = image.load()
    width, height = image.size
    sides = []
    if any(pixels[0, y][3] > alpha_threshold for y in range(height)):
        sides.append("left")
    if any(pixels[width - 1, y][3] > alpha_threshold for y in range(height)):
        sides.append("right")
    if any(pixels[x, 0][3] > alpha_threshold for x in range(width)):
        sides.append("top")
    if any(pixels[x, height - 1][3] > alpha_threshold for x in range(width)):
        sides.append("bottom")
    return sides


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare a generated sprite image as a horizontal spritesheet.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--canvas-size", default="256x256", type=parse_size)
    parser.add_argument("--frames", required=True, type=int)
    parser.add_argument("--grid", default="1x1", type=parse_grid)
    parser.add_argument("--min-margin", default=16, type=int)
    parser.add_argument("--expected-feet-y", default=236, type=int)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--speck-min-area", default=64, type=int)
    parser.add_argument("--fringe-lightness", default=150, type=int)
    parser.add_argument("--fringe-chroma", default=28, type=int)
    parser.add_argument("--fringe-radius", default=2, type=int)
    parser.add_argument("--fringe-max-area", default=96, type=int)
    parser.add_argument("--background-tolerance", default=24, type=int)
    parser.add_argument("--contour-radius", default=2, type=int)
    parser.add_argument("--background-color", default="auto", type=parse_rgb_color)
    parser.add_argument("--border-secondary-max-ratio", default=0.2, type=float)
    parser.add_argument("--target-apparent-height", default=0, type=int)
    parser.add_argument("--scale-density-ratio", default=0.12, type=float)
    parser.add_argument("--scale-min-pixels", default=6, type=int)
    args = parser.parse_args()

    if args.frames <= 0:
        raise ValueError("--frames must be positive.")

    columns, rows = args.grid
    if columns * rows < args.frames:
        raise ValueError("--grid must have at least as many cells as --frames.")

    image = Image.open(args.input).convert("RGBA")
    source_frames = split_existing_horizontal_sheet(image, args.canvas_size, args.frames)
    if source_frames is None:
        source_frames = split_grid(image, columns, rows, args.frames)

    prepared_frames: list[Image.Image] = []
    clipping_errors: list[str] = []
    for source_index, source_frame in enumerate(source_frames):
        transparent = clean_sprite_alpha(
            source_frame,
            alpha_threshold=args.alpha_threshold,
            speck_min_area=args.speck_min_area,
            fringe_lightness=args.fringe_lightness,
            fringe_chroma=args.fringe_chroma,
            fringe_radius=args.fringe_radius,
            fringe_max_area=args.fringe_max_area,
            background_tolerance=args.background_tolerance,
            contour_radius=args.contour_radius,
            background_color=args.background_color,
        )
        transparent = remove_border_secondary_components(
            transparent,
            alpha_threshold=args.alpha_threshold,
            max_area_ratio=args.border_secondary_max_ratio,
        )
        clipped_sides = source_edge_sides(transparent, alpha_threshold=max(args.alpha_threshold, 32))
        if clipped_sides:
            clipping_errors.append(f"frame {source_index + 1}: {', '.join(clipped_sides)}")
        prepared_frames.append(
            fit_to_canvas(
                transparent,
                canvas_size=args.canvas_size,
                min_margin=args.min_margin,
                expected_feet_y=args.expected_feet_y,
                target_apparent_height=args.target_apparent_height,
                scale_density_ratio=args.scale_density_ratio,
                scale_min_pixels=args.scale_min_pixels,
            )
        )

    if clipping_errors:
        print(
            "PREPARE_WARNING: Source frames have foreground touching a cell edge ("
            + "; ".join(clipping_errors)
            + "). Regenerate with every book, hand, effect and limb fully inside its own grid cell."
        )

    frame_w, frame_h = args.canvas_size
    sheet = Image.new("RGBA", (frame_w * len(prepared_frames), frame_h), (0, 0, 0, 0))
    for index, frame in enumerate(prepared_frames):
        sheet.alpha_composite(frame, (index * frame_w, 0))

    args.output.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(args.output)
    print(f"saved {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
