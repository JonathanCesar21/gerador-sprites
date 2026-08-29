from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image

from prepare_sprite_frame import alpha_bbox, clean_sprite_alpha, parse_rgb_color


def parse_size(value: str) -> tuple[int, int]:
    parts = value.lower().split("x", 1)
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("Use WIDTHxHEIGHT, por exemplo 512x512.")
    width, height = (int(part) for part in parts)
    if width <= 0 or height <= 0:
        raise argparse.ArgumentTypeError("Canvas size must be positive.")
    return width, height


def prepare_icon(
    image: Image.Image,
    canvas_size: tuple[int, int],
    min_margin: int,
    alpha_threshold: int,
    background_tolerance: int,
    contour_radius: int,
    background_color: tuple[int, int, int] | None,
) -> Image.Image:
    cleaned = clean_sprite_alpha(
        image.convert("RGBA"),
        alpha_threshold=alpha_threshold,
        speck_min_area=16,
        fringe_lightness=190,
        fringe_chroma=24,
        fringe_radius=2,
        fringe_max_area=128,
        background_tolerance=background_tolerance,
        contour_radius=contour_radius,
        background_color=background_color,
    )
    bbox = alpha_bbox(cleaned, alpha_threshold)
    cropped = cleaned.crop(bbox)
    canvas_w, canvas_h = canvas_size
    max_w = max(1, canvas_w - min_margin * 2)
    max_h = max(1, canvas_h - min_margin * 2)
    scale = min(max_w / cropped.width, max_h / cropped.height)
    target_size = (
        max(1, round(cropped.width * scale)),
        max(1, round(cropped.height * scale)),
    )
    resized = cropped.resize(target_size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
    left = (canvas_w - resized.width) // 2
    top = (canvas_h - resized.height) // 2
    canvas.alpha_composite(resized, (left, top))
    return canvas


def main() -> int:
    parser = argparse.ArgumentParser(description="Remove background and normalize a generated item icon.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--canvas-size", default="512x512", type=parse_size)
    parser.add_argument("--min-margin", default=48, type=int)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--background-tolerance", default=28, type=int)
    parser.add_argument("--contour-radius", default=1, type=int)
    parser.add_argument("--background-color", default="auto", type=parse_rgb_color)
    args = parser.parse_args()

    prepared = prepare_icon(
        Image.open(args.input),
        canvas_size=args.canvas_size,
        min_margin=args.min_margin,
        alpha_threshold=args.alpha_threshold,
        background_tolerance=args.background_tolerance,
        contour_radius=args.contour_radius,
        background_color=args.background_color,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    prepared.save(args.output, format="PNG")
    print(f"saved {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
