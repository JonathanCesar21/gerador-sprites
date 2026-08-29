from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image


def parse_threshold(value: str) -> int:
    threshold = int(value)
    if threshold < 0 or threshold > 255:
        raise argparse.ArgumentTypeError("Alpha threshold must be between 0 and 255.")
    return threshold


def luminance(pixel: tuple[int, int, int]) -> float:
    red, green, blue = pixel
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def foreground_luminances(image: Image.Image, alpha_threshold: int) -> list[float]:
    return [
        luminance((red, green, blue))
        for red, green, blue, alpha in image.getdata()
        if alpha > alpha_threshold
    ]


def percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    weight = position - lower
    return ordered[lower] * (1 - weight) + ordered[upper] * weight


def clamp(value: float, minimum: float, maximum: float) -> float:
    return max(minimum, min(maximum, value))


def apply_luminance_map(
    image: Image.Image,
    source_luminances: list[float],
    alpha_threshold: int,
) -> tuple[Image.Image, dict[str, float]]:
    target_luminances = foreground_luminances(image, alpha_threshold)
    if len(source_luminances) < 16 or len(target_luminances) < 16:
        return image, {"sourceP10": 0, "sourceP50": 0, "sourceP90": 0, "targetP10": 0, "targetP50": 0, "targetP90": 0}

    source_p10, source_p50, source_p90 = (percentile(source_luminances, fraction) for fraction in (0.1, 0.5, 0.9))
    target_p10, target_p50, target_p90 = (percentile(target_luminances, fraction) for fraction in (0.1, 0.5, 0.9))
    source_span = max(1.0, source_p90 - source_p10)
    target_span = max(1.0, target_p90 - target_p10)
    slope = source_span / target_span
    offset = source_p10 - target_p10 * slope

    pixels = image.load()
    for y in range(image.height):
        for x in range(image.width):
            red, green, blue, alpha = pixels[x, y]
            if alpha <= alpha_threshold:
                continue
            current = luminance((red, green, blue))
            mapped = clamp(current * slope + offset, 0, 255)
            if current <= 1:
                factor = 0.0 if mapped <= 1 else 1.0
            else:
                factor = mapped / current
            pixels[x, y] = (
                round(clamp(red * factor, 0, 255)),
                round(clamp(green * factor, 0, 255)),
                round(clamp(blue * factor, 0, 255)),
                alpha,
            )

    return image, {
        "sourceP10": round(source_p10, 2),
        "sourceP50": round(source_p50, 2),
        "sourceP90": round(source_p90, 2),
        "targetP10": round(target_p10, 2),
        "targetP50": round(target_p50, 2),
        "targetP90": round(target_p90, 2),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Lock generated sprite luminance to a previous approved asset.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--alpha-threshold", default=8, type=parse_threshold)
    args = parser.parse_args()

    image = Image.open(args.input).convert("RGBA")
    reference = Image.open(args.reference).convert("RGBA")
    source_luminances = foreground_luminances(reference, args.alpha_threshold)
    image, stats = apply_luminance_map(image, source_luminances, args.alpha_threshold)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    image.save(args.output)
    print(
        "PALETTE_LOCK: "
        f"source p50={stats['sourceP50']}; target p50={stats['targetP50']}; "
        f"output={args.output}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
