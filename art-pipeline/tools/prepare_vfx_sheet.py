from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image

from prepare_sprite_frame import alpha_bbox, clean_sprite_alpha, parse_rgb_color


def parse_size(value: str) -> tuple[int, int]:
    parts = value.lower().split("x", 1)
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("Use WIDTHxHEIGHT, for example 256x256.")
    try:
        width, height = (int(part) for part in parts)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Size must contain integers.") from exc
    if width <= 0 or height <= 0:
        raise argparse.ArgumentTypeError("Size must be positive.")
    return width, height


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


def split_source_frames(
    image: Image.Image,
    canvas_size: tuple[int, int],
    frames: int,
    columns: int,
    rows: int,
) -> list[Image.Image]:
    frame_w, frame_h = canvas_size
    if image.size == (frame_w * frames, frame_h):
        return [image.crop((index * frame_w, 0, (index + 1) * frame_w, frame_h)) for index in range(frames)]
    return split_grid(image, columns, rows, frames)


def source_edge_sides(image: Image.Image, alpha_threshold: int = 32) -> list[str]:
    pixels = image.load()
    width, height = image.size
    sides: list[str] = []
    if any(pixels[0, y][3] > alpha_threshold for y in range(height)):
        sides.append("left")
    if any(pixels[width - 1, y][3] > alpha_threshold for y in range(height)):
        sides.append("right")
    if any(pixels[x, 0][3] > alpha_threshold for x in range(width)):
        sides.append("top")
    if any(pixels[x, height - 1][3] > alpha_threshold for x in range(width)):
        sides.append("bottom")
    return sides


def fit_to_canvas(sprite: Image.Image, canvas_size: tuple[int, int], min_margin: int) -> Image.Image:
    canvas_w, canvas_h = canvas_size
    left, top, right, bottom = alpha_bbox(sprite, 8)
    cropped = sprite.crop((left, top, right, bottom))
    max_w = max(1, canvas_w - min_margin * 2)
    max_h = max(1, canvas_h - min_margin * 2)
    scale = min(1.0, max_w / cropped.width, max_h / cropped.height)
    target_size = (
        max(1, round(cropped.width * scale)),
        max(1, round(cropped.height * scale)),
    )
    resized = cropped.resize(target_size, Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
    offset = ((canvas_w - resized.width) // 2, (canvas_h - resized.height) // 2)
    canvas.alpha_composite(resized, offset)
    return canvas


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare a generated transparent VFX sprite sheet.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--canvas-size", default="256x256", type=parse_size)
    parser.add_argument("--frames", required=True, type=int)
    parser.add_argument("--grid", default="3x2", type=parse_size)
    parser.add_argument("--min-margin", default=16, type=int)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--speck-min-area", default=4, type=int)
    parser.add_argument("--fringe-lightness", default=150, type=int)
    parser.add_argument("--fringe-chroma", default=28, type=int)
    parser.add_argument("--fringe-radius", default=2, type=int)
    parser.add_argument("--fringe-max-area", default=96, type=int)
    parser.add_argument("--background-tolerance", default=24, type=int)
    parser.add_argument("--contour-radius", default=1, type=int)
    parser.add_argument("--background-color", default="auto", type=parse_rgb_color)
    args = parser.parse_args()

    if args.frames <= 0:
        raise ValueError("--frames must be positive.")
    columns, rows = args.grid
    if columns * rows < args.frames:
        raise ValueError("--grid must have at least as many cells as --frames.")

    image = Image.open(args.input).convert("RGBA")
    source_frames = split_source_frames(image, args.canvas_size, args.frames, columns, rows)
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
        clipped_sides = source_edge_sides(transparent, alpha_threshold=max(args.alpha_threshold, 32))
        if clipped_sides:
            clipping_errors.append(f"frame {source_index + 1}: {', '.join(clipped_sides)}")
        prepared_frames.append(fit_to_canvas(transparent, args.canvas_size, args.min_margin))

    if clipping_errors:
        print(
            "PREPARE_WARNING: Source frames have foreground touching a cell edge ("
            + "; ".join(clipping_errors)
            + "). Regenerate with every visible effect fully inside its own grid cell."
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
